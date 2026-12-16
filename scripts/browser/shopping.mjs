import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChrome, waitFor } from './chrome.mjs'
import { fixture, recipe, week } from './shopping-fixture.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const baselineRef = process.env.MEALHELP_TEST_BASELINE ?? '8834ea146eb17aff8485e58513cf721e7da3b3d1'
const artifactDir = process.env.MEALHELP_TEST_ARTIFACTS && resolve(process.env.MEALHELP_TEST_ARTIFACTS)
const scratch = await mkdtemp(join(tmpdir(), 'mealhelp-browser-'))
const baseline = join(scratch, 'baseline')
const candidate = join(scratch, 'candidate')
let release = join(baseline, 'dist')
let server
let chrome

const mimeTypes = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
}
const button = (name) => `[...document.querySelectorAll('button')].find(button =>
  button.getClientRects().length && !button.disabled &&
  (button.getAttribute('aria-label') ?? button.textContent.trim()) === ${JSON.stringify(name)})`
const row = (name) => `[...document.querySelectorAll('main li label')].find(label =>
  label.getClientRects().length && label.textContent.includes(${JSON.stringify(name)}))`
const status = (message) => `document.querySelector('main')?.innerText.includes(${JSON.stringify(message)})`
const selector = (css) => `document.querySelector(${JSON.stringify(css)})`

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

async function prepareBuilds() {
  await mkdir(baseline)
  const archive = join(scratch, 'baseline.tar')
  run('git', ['archive', '--format=tar', `--output=${archive}`, baselineRef])
  run('tar', ['-xf', archive, '-C', baseline])
  const currentLock = await readFile(join(root, 'package-lock.json'))
  const oldLock = await readFile(join(baseline, 'package-lock.json'))
  if (currentLock.equals(oldLock)) {
    await symlink(join(root, 'node_modules'), join(baseline, 'node_modules'), 'junction')
  } else {
    run('npm', ['ci'], baseline)
  }
  run('npm', ['run', 'build'], baseline)
  run('npm', ['run', 'build', '--', '--outDir', candidate])
}

async function serveBuilds() {
  server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
      const prefix = '/MealHelp/'
      if (!path.startsWith(prefix)) return response.writeHead(404).end()
      const file = resolve(release, path.slice(prefix.length) || 'index.html')
      if (!file.startsWith(release + sep)) return response.writeHead(404).end()
      const body = await readFile(file)
      return response.writeHead(200, {
        'Cache-Control': 'no-cache',
        'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream',
      }).end(body)
    } catch {
      return response.writeHead(404).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return `http://127.0.0.1:${server.address().port}/MealHelp/`
}

async function readTable(name) {
  return chrome.evaluate(`new Promise((resolve, reject) => {
    const request = indexedDB.open('mealhelp')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(${JSON.stringify(name)}, 'readonly')
      const rows = tx.objectStore(${JSON.stringify(name)}).getAll()
      tx.oncomplete = () => { db.close(); resolve(rows.result) }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
  })`)
}

async function reload() {
  await chrome.evaluate('window.beforeShoppingTestReload = true')
  await chrome.send('Page.reload')
  await chrome.wait("!window.beforeShoppingTestReload && document.querySelector('main h1')?.textContent === 'Grocery list'")
}

async function importBackup(data) {
  const file = join(scratch, 'fixture.json')
  await writeFile(file, JSON.stringify(data))
  await chrome.wait("document.querySelector('main h1')?.textContent === 'Settings'")
  await chrome.send('DOM.enable')
  const { root: document } = await chrome.send('DOM.getDocument')
  const { nodeId } = await chrome.send('DOM.querySelector', {
    nodeId: document.nodeId, selector: 'main input[type=file][accept*=".json"]',
  })
  assert.ok(nodeId, 'The Settings backup picker is available')
  await chrome.send('DOM.setFileInputFiles', { nodeId, files: [file] })
  await chrome.click(button("Merge with what's here"))
  await chrome.wait("document.body.innerText.includes('Merged the backup')")
}

async function upgradeFromBaseline(base) {
  const groceryRoute = `#/grocery?week=${week}`
  await chrome.send('Page.navigate', { url: `${base}#/settings` })
  await importBackup(fixture)
  assert.deepEqual(await readTable('recipes'), [recipe])
  await chrome.evaluate(`location.hash = ${JSON.stringify(groceryRoute)}`)
  await chrome.wait("navigator.serviceWorker.getRegistration().then(reg => reg?.active?.state === 'activated')")
  // The first installation does not claim its original page.
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (await chrome.evaluate('Boolean(navigator.serviceWorker.controller)')) break
    await chrome.evaluate(`location.replace('?browser-rehearsal=${attempt}' + location.hash); true`)
    await chrome.wait(`location.search === '?browser-rehearsal=${attempt}' && document.querySelector('main h1')?.textContent === 'Grocery list'`)
  }
  await chrome.wait('navigator.serviceWorker.controller')

  const oldAdd = selector('input[aria-label="Find or add a grocery item"]')
  const newAdd = selector('input[aria-label="Add a grocery item"]')
  await chrome.wait(`(${oldAdd}) || (${newAdd})`)
  const usesOldAdd = await chrome.evaluate(`Boolean(${oldAdd})`)
  await chrome.fill(usesOldAdd ? oldAdd : newAdd, 'Tea bags')
  await chrome.click(button(usesOldAdd ? 'Add' : 'Add item'))
  await chrome.click(row('Tea bags'))
  await waitFor(async () => (await readTable('groceryLists'))[0]?.items.some(
    (item) => item.name === 'Tea bags' && item.checked,
  ), 'the saved check-off in the previous release')
  const savedBefore = await readTable('recipes')

  release = candidate
  await chrome.evaluate('navigator.serviceWorker.ready.then(reg => reg.update()).then(() => true)')
  await chrome.click(button('Refresh'))
  await chrome.wait(selector('input[aria-label="Add a grocery item"]'))
  await chrome.wait(status('List complete!'))
  assert.deepEqual(await readTable('recipes'), savedBefore)
  await chrome.click(button('Done (1)'))
  await chrome.wait(`(${row('Tea bags')})?.querySelector('input').checked`)
  process.stdout.write('Same-origin update preserved the saved recipe and the checked item.\n')
}

async function shop() {
  await chrome.click(button('List tools'))
  await chrome.click(button('Update from plan'))
  await chrome.wait(status('50 left'))
  await chrome.wait(`(${row('Frozen peas')})?.closest('section')?.querySelector('h2')?.textContent.trim() === 'Frozen'`)
  assert.equal(await chrome.evaluate(`Boolean(${row('Broccolis')}) || Boolean(${row('Cilantros')})`), false)
  await chrome.click(button('Find on list'))
  await chrome.fill(selector('input[aria-label="Find on list"]'), 'jalapeno')
  await chrome.wait(row('Jalapeño'))
  await chrome.wait(`!(${row('Yellow onion')})`)
  await chrome.click(button('Close search'))

  await chrome.click(button('Details for Lemons'))
  await chrome.fill(selector('dialog[open] input'), '4')
  await chrome.wait(`(${button('Save')}) && !(${button('Save')}).disabled`)
  await chrome.click(button('Save'))
  await chrome.wait(`(${row('Lemons')})?.textContent.includes('4')`)

  const aisle = selector('select[aria-label="Jump to aisle"]')
  await chrome.evaluate(`{
    const select = (${aisle})
    select.value = [...select.options].find(option => option.textContent === 'Dairy & Eggs').value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }`)
  await chrome.wait("document.activeElement?.textContent.trim() === 'Dairy & Eggs'")
  const addInput = selector('input[aria-label="Add a grocery item"]')
  await chrome.wait(`window.scrollY > 250 && (${addInput}).getBoundingClientRect().top < 70`)
  await chrome.fill(selector('input[aria-label="Add a grocery item"]'), '2 apples, Honeycrisp')
  await chrome.click(button('Add item'))
  await chrome.wait(status('51 left'))
  assert.ok(await chrome.evaluate('window.scrollY > 250'), 'Quick add keeps the current aisle in view')
  const point = await chrome.evaluate(`(() => {
    const label = (${row('Butter')})
    const rectangle = label.getBoundingClientRect()
    const point = { x: rectangle.left + 52, y: rectangle.top + rectangle.height / 2 }
    if (!label.contains(document.elementFromPoint(point.x, point.y))) throw new Error('Butter is not reachable in the viewport')
    return point
  })()`)
  await chrome.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await chrome.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await chrome.wait(status('50 left'))
  await chrome.click(button('Undo'))
  await chrome.wait(status('51 left'))
  await chrome.wait(row('Butter'))
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 390)

  if (artifactDir) {
    await mkdir(artifactDir, { recursive: true })
    await chrome.wait("!document.body.innerText.includes('List updated from your plan.')")
    await chrome.evaluate('window.scrollTo(0, 0)')
    await chrome.screenshot(join(artifactDir, 'shopping-preview.png'))
    const groceryLists = await readTable('groceryLists')
    await writeFile(join(artifactDir, 'synthetic-shopping-backup.json'), JSON.stringify({
      ...fixture, data: { ...fixture.data, groceryLists },
    }, null, 2))
  }
  process.stdout.write('50-item trip passed plan rebuild, find, quick add, quantity edit, aisle jump, touch check-off, and undo.\n')
}

const price = { key: 'milk', price: 3.49, unit: 'each', updatedAt: '2026-12-07T12:00:00.000Z' }

async function mergeOlderBackup() {
  await chrome.evaluate("location.hash = '#/settings'")
  await importBackup({
    ...fixture,
    data: {
      recipes: [{ ...recipe, notes: 'Old backup note', updatedAt: '2026-12-01T12:00:00.000Z' }],
      priceBook: [price],
      groceryLists: [{
        id: 'older-phone-list', weekStart: week, updatedAt: '2026-12-07T12:00:00.000Z',
        createdAt: '2026-12-07T12:00:00.000Z',
        items: [{
          id: 'old-bread', key: 'crispbread', name: 'Crispbread',
          checked: false, manual: true, category: 'Bakery', quantities: [], sources: [],
        }],
      }],
    },
  })
  assert.deepEqual(await readTable('recipes'), [recipe])
  assert.deepEqual(await readTable('priceBook'), [price])
  await chrome.evaluate(`location.hash = '#/grocery?week=${week}'`)
  await chrome.wait(status('52 left'))
  assert.equal((await readTable('groceryLists')).length, 1)
  await chrome.wait(row('Crispbread'))
  process.stdout.write('Merging an older backup restored the custom price and kept the current recipe.\n')
}

async function checkOffline() {
  await chrome.send('Network.enable')
  await chrome.send('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  })
  await chrome.wait('navigator.onLine === false')
  await reload()
  await chrome.wait(status('52 left'))
  await chrome.wait(`(${row('Lemons')})?.textContent.includes('4')`)
  await chrome.click(row('Lemons'))
  await chrome.wait(status('51 left'))
  await reload()
  await chrome.wait(status('51 left'))
  await chrome.click(button('Done (2)'))
  await chrome.wait(`(${row('Lemons')})?.querySelector('input').checked`)
  assert.deepEqual(await readTable('recipes'), [recipe])
  await chrome.evaluate("location.hash = '#/settings'")
  const downloads = join(scratch, 'downloads')
  await mkdir(downloads)
  await chrome.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  await chrome.click(button('Export backup'))
  const backup = await waitFor(async () => {
    const name = (await readdir(downloads)).find((file) => file.endsWith('.json'))
    return name && JSON.parse(await readFile(join(downloads, name), 'utf8'))
  }, 'the exported offline backup')
  assert.deepEqual(backup.data.recipes, [recipe])
  assert.deepEqual(backup.data.priceBook, [price])
  assert.ok(backup.data.groceryLists[0].items.some((item) => item.name === 'Lemons' && item.checked))
  process.stdout.write('Offline reload and check-off passed. The saved recipe still matches the original.\n')
}

try {
  await prepareBuilds()
  const base = await serveBuilds()
  chrome = await openChrome(join(scratch, 'chrome'))
  await chrome.send('Runtime.enable')
  await chrome.send('Page.enable')
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  await upgradeFromBaseline(base)
  await shop()
  await mergeOlderBackup()
  await checkOffline()
  assert.deepEqual(chrome.exceptions, [])
} catch (error) {
  if (chrome) {
    const diagnostics = await chrome.evaluate(`navigator.serviceWorker?.getRegistration().then(reg => ({
      page: location.href,
      scope: reg?.scope,
      worker: reg?.active?.state,
      controlled: Boolean(navigator.serviceWorker.controller),
      screen: document.querySelector('main')?.innerText.slice(0, 350),
    }))`).catch(() => undefined)
    if (diagnostics) process.stderr.write(`Browser state: ${JSON.stringify(diagnostics)}\n`)
  }
  throw error
} finally {
  try {
    await chrome?.close()
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    await rm(scratch, { recursive: true, force: true })
  }
}
