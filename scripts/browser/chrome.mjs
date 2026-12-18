import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

export async function waitFor(check, description) {
  const deadline = Date.now() + 20_000
  let lastError
  while (Date.now() < deadline) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await pause(75)
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError })
}

export async function openChrome(profile) {
  const executable = process.env.CHROME_BIN ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'chromium')
  const child = spawn(executable, [
    '--headless', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--no-first-run',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  let startupError
  let stderr = ''
  child.once('error', (error) => { startupError = error })
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  const close = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    child.kill()
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'Chrome to exit')
  }
  try {
    const port = await waitFor(async () => {
      if (startupError) return true
      const address = await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
      return Number(address.split('\n')[0])
    }, 'the isolated Chrome debugging port')
    if (startupError) throw startupError
    const targets = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const initial = (await targets()).find((target) => target.type === 'page')
    const client = await connectTarget(initial.webSocketDebuggerUrl, close)
    return {
      ...client,
      async openTab(url) {
        const { targetId } = await client.send('Target.createTarget', { url, background: true })
        const target = await waitFor(async () => (await targets()).find(
          (entry) => entry.id === targetId,
        ), 'the second disposable Chrome tab')
        return connectTarget(target.webSocketDebuggerUrl, () => client.send('Target.closeTarget', { targetId }))
      },
    }
  } catch (error) {
    await close()
    throw new Error(`Could not start Chrome. Set CHROME_BIN to a Chrome or Chromium executable.\n${stderr}`, { cause: error })
  }
}

async function connectTarget(url, close) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })

  const requests = new Map()
  const exceptions = []
  let nextId = 0
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Runtime.exceptionThrown') {
      const { text, exception } = message.params.exceptionDetails
      exceptions.push(exception?.description ?? text)
    }
    const request = requests.get(message.id)
    if (!request) return
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
  })
  const send = async (method, params = {}) => {
    const id = ++nextId
    const response = new Promise((resolve, reject) => requests.set(id, { resolve, reject }))
    const timeout = AbortSignal.timeout(20_000)
    const onTimeout = () => requests.get(id)?.reject(new Error(`Chrome timed out executing ${method}`))
    timeout.addEventListener('abort', onTimeout)
    try {
      socket.send(JSON.stringify({ id, method, params }))
      return await response
    } finally {
      timeout.removeEventListener('abort', onTimeout)
      requests.delete(id)
    }
  }
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  const wait = (expression) => waitFor(() => evaluate(`Promise.resolve(${expression}).then(Boolean)`), expression)
  const click = async (expression) => {
    await wait(expression)
    await evaluate(`(${expression}).click()`)
  }
  const fill = async (expression, value) => {
    await wait(expression)
    await evaluate(`{ const input = (${expression}); input.focus(); input.select() }`)
    await send('Input.insertText', { text: value })
    await wait(`(${expression})?.value === ${JSON.stringify(value)}`)
  }
  const screenshot = async (path) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(path, Buffer.from(data, 'base64'))
  }
  return {
    send, evaluate, wait, click, fill, screenshot, exceptions,
    async close() {
      socket.close()
      await close()
    },
  }
}
