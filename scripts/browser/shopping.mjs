import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { deflateSync, strToU8 } from 'fflate'
import { fileURLToPath } from 'node:url'
import { openChrome, waitFor } from './chrome.mjs'
import { fixture, longTripFixture, longTripWeek, recipe, week } from './shopping-fixture.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const baselineRef = process.env.MEALHELP_TEST_BASELINE ?? '8834ea146eb17aff8485e58513cf721e7da3b3d1'
const artifactDir = process.env.MEALHELP_TEST_ARTIFACTS && resolve(process.env.MEALHELP_TEST_ARTIFACTS)
const scratch = await mkdtemp(join(tmpdir(), 'mealhelp-browser-'))
const baseline = join(scratch, 'baseline')
const candidate = join(scratch, 'candidate')
let release = join(baseline, 'dist')
let server
let chrome
let recipeBeforeBackup

const mimeTypes = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json',
}
const button = (name) => `[...document.querySelectorAll('button')].find(button =>
  button.getClientRects().length && !button.disabled &&
  (button.getAttribute('aria-label') ?? button.textContent.trim()) === ${JSON.stringify(name)})`
const row = (name) => `[...document.querySelectorAll('main li label')].find(label =>
  label.getClientRects().length && label.textContent.includes(${JSON.stringify(name)}))`
const status = (message) => `document.querySelector('main')?.innerText.includes(${JSON.stringify(message)})`
const selector = (css) => `document.querySelector(${JSON.stringify(css)})`
const artworkLoaded = (name) => `(${selector(`main img[src$="/ui-art/${name}.webp"][alt=""]`)})?.naturalWidth > 0`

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

// A native connection lets the test advance IndexedDB while the old page
// still shows the shopper's previous view, as with a suspended document.
async function checkWhileInterrupted(weekStart, selection) {
  await chrome.evaluate(`new Promise((resolve, reject) => {
    const target = ${JSON.stringify(selection)}
    const request = indexedDB.open('mealhelp')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('groceryLists', 'readwrite')
      const store = tx.objectStore('groceryLists')
      const lookup = store.index('weekStart').get(${JSON.stringify(weekStart)})
      lookup.onsuccess = () => {
        const list = lookup.result
        store.put({ ...list, items: list.items.map(item =>
          item.id === target.id || item.category === target.aisle ? { ...item, checked: true } : item) })
      }
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
  })`)
}

async function reload() {
  await chrome.evaluate('window.beforeShoppingTestReload = true')
  await chrome.send('Page.reload')
  await chrome.wait("!window.beforeShoppingTestReload && document.querySelector('main h1')?.textContent === 'Grocery list'")
}

async function importBackup(data, replace = false) {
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
  await chrome.click(button(replace ? 'Replace everything' : "Merge with what's here"))
  const message = replace ? 'Replaced everything with the backup' : 'Merged the backup'
  await chrome.wait(`document.body.innerText.includes(${JSON.stringify(message)})`)
}

async function controlCurrentGroceryPage() {
  await chrome.wait("navigator.serviceWorker.getRegistration().then(reg => reg?.active?.state === 'activated')")
  // The first installation does not claim its original page.
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (await chrome.evaluate('Boolean(navigator.serviceWorker.controller)')) break
    await chrome.evaluate(`location.replace('?browser-rehearsal=${attempt}' + location.hash); true`)
    await chrome.wait(`location.search === '?browser-rehearsal=${attempt}' && document.querySelector('main h1')?.textContent === 'Grocery list'`)
  }
  await chrome.wait('navigator.serviceWorker.controller')

}

async function activateGroceryBuild(directory) {
  release = directory
  await chrome.evaluate('navigator.serviceWorker.ready.then(reg => reg.update()).then(() => true)')
  await chrome.evaluate('window.beforeShoppingUpdate = true')
  await chrome.click(button('Refresh'))
  await chrome.wait(`!window.beforeShoppingUpdate && document.querySelector('main h1')?.textContent === 'Grocery list' &&
    document.querySelector('input[aria-label="Add or find a grocery item"], input[aria-label="Find or add a grocery item"], input[aria-label="Add a grocery item"]')`)
}

async function upgradeFromBaseline(base) {
  const groceryRoute = `#/grocery?week=${week}`
  await chrome.send('Page.navigate', { url: `${base}#/settings` })
  await importBackup(fixture)
  assert.deepEqual(await readTable('recipes'), [recipe])
  await chrome.evaluate(`location.hash = ${JSON.stringify(groceryRoute)}`)
  await controlCurrentGroceryPage()

  const oldAdd = selector('input[aria-label="Find or add a grocery item"]')
  const newAdd = selector('input[aria-label="Add a grocery item"], input[aria-label="Add or find a grocery item"]')
  await chrome.wait(`(${oldAdd}) || (${newAdd})`)
  const usesOldAdd = await chrome.evaluate(`Boolean(${oldAdd})`)
  await chrome.fill(usesOldAdd ? oldAdd : newAdd, usesOldAdd ? '3 Tea bags' : 'Tea bags')
  await chrome.click(button(usesOldAdd ? 'Add' : 'Add item'))
  if (!usesOldAdd) {
    await chrome.click(button('Details for Tea bags'))
    await chrome.fill(selector('dialog[open] input'), '3')
    await chrome.click(button('Save'))
  }
  await chrome.wait(`(${row('Tea bags')})?.textContent.includes('3')`)
  await chrome.click(row('Tea bags'))
  await waitFor(async () => (await readTable('groceryLists'))[0]?.items.some(
    (item) => item.name === 'Tea bags' && item.checked,
  ), 'the saved check-off in the previous release')
  const savedBefore = await readTable('recipes')
  const groceriesBefore = await readTable('groceryLists')

  await activateGroceryBuild(candidate)
  await chrome.wait(status('List complete!'))
  await chrome.wait(artworkLoaded('shop-done'))
  assert.deepEqual(await readTable('recipes'), savedBefore)
  assert.deepEqual(await readTable('groceryLists'), groceriesBefore)
  await chrome.click(button('Done (1)'))
  await chrome.wait(`(${row('Tea bags')})?.querySelector('input').checked`)
  process.stdout.write('Same-origin update preserved the full recipe and grocery records, including the quantity edit and check-off.\n')
}

async function shop() {
  await chrome.click(button('List tools'))
  await chrome.click(button('Update from plan'))
  await chrome.wait(status('50 left'))
  await chrome.wait(`(${row('Frozen peas')})?.closest('section')?.querySelector('h2')?.textContent.trim() === 'Frozen'`)
  assert.equal(await chrome.evaluate(`Boolean(${row('Broccolis')}) || Boolean(${row('Cilantros')})`), false)
  const addField = selector('input[aria-label="Add or find a grocery item"]')
  await chrome.fill(addField, 'jalapeno')
  const options = selector('ul[aria-label="On your list"]')
  const match = selector('ul[aria-label="On your list"] button')
  await chrome.wait(`(${match})?.textContent.includes('Jalapeño')`)
  assert.ok(await chrome.evaluate(`Boolean(${row('Yellow onion')})`), 'Finding an item keeps the list in place')
  await chrome.click(match)
  await chrome.wait(`document.activeElement?.closest('label')?.textContent.includes('Jalapeño')`)
  await chrome.wait(`(${addField}).value === '' && !(${options})`)
  await chrome.fill(addField, 'yellow onion')
  await chrome.click(button('Find Yellow onions on the list'))
  await chrome.wait("document.activeElement?.closest('label')?.textContent.includes('Yellow onion')")
  await chrome.wait(status('50 left'))
  await chrome.fill(addField, 'Tea bags')
  await chrome.wait(`(${match})?.textContent.includes('Done')`)
  await chrome.click(button('Find Tea bags on the list'))
  await chrome.wait(`document.activeElement?.closest('label')?.textContent.includes('Tea bags')`)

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
  const addInput = addField
  await chrome.wait(`window.scrollY > 250 && (${addInput}).getBoundingClientRect().top < 70`)
  await chrome.fill(addInput, '2 apples, Honeycrisp')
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

async function openGroceriesFromPlan() {
  await chrome.evaluate(`location.hash = '#/plan/${week}'`)
  await chrome.wait(status(recipe.title))
  const plannerLink = button('Grocery list')
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 320, height: 700, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.wait('document.documentElement.clientWidth === 320')
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 320)
  assert.ok(await chrome.evaluate(`(${plannerLink}).getBoundingClientRect().right <= 320`))
  await chrome.click(button('Plan tools'))
  const printHref = selector('dialog[open] a[href*="/print/"]')
  await chrome.wait(printHref)
  assert.equal(await chrome.evaluate(`(${printHref}).getAttribute('href')`), `#/print/${week}`)
  await chrome.wait(button('Copy last week'))
  await chrome.click(button('Close'))
  await chrome.click(plannerLink)
  await chrome.wait(`location.hash === '#/grocery?week=${week}'`)
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
}

async function checkQuantityReview() {
  await chrome.click(row('Butter'))
  await chrome.wait(status('50 left'))
  const done = button('Done (2)')
  if (!(await chrome.evaluate(`Boolean(${button('Clear checked items')})`))) {
    await chrome.click(done)
  }
  await chrome.click(button('Clear checked items'))
  await chrome.wait(`!Boolean(${row('Butter')})`)
  await chrome.click(button('Undo'))
  await chrome.wait(done)
  await chrome.click(button('Clear checked items'))
  await chrome.wait(`!Boolean(${row('Butter')}) && !Boolean(${row('Tea bags')})`)
  await openGroceriesFromPlan()
  await chrome.wait(status('50 left'))
  assert.equal(await chrome.evaluate(`Boolean(${row('Butter')})`), false)

  await chrome.evaluate(`location.hash = '#/plan/${week}'`)
  await chrome.click(`[...document.querySelectorAll('main [draggable="true"] button')].find(
    (candidate) => candidate.textContent.includes(${JSON.stringify(recipe.title)})
  )`)
  const servings = selector('dialog[open] #servings')
  await chrome.fill(servings, '8')
  await waitFor(async () => (await readTable('plannedMeals')).find((meal) => meal.id === 'test-dinner')?.servings === 8,
    'the updated servings on the planned recipe')
  await chrome.wait(`(${servings})?.value === '8'`)
  await chrome.click(button('Close'))
  await chrome.click(button('Grocery list'))
  await chrome.wait(`location.hash === '#/grocery?week=${week}'`)
  await chrome.wait(status('51 left'))
  await chrome.wait(`(${row('Butter')})?.textContent.includes('More needed')`)
  await chrome.wait(`(${row('Butter')})?.textContent.includes('2')`)
  await chrome.wait(`(${row('Lemons')})?.textContent.includes('4')`)
  process.stdout.write('Planner selected the right week, archived purchases stayed covered, and only the increased amount reopened.\n')
}

async function checkSharedTrip() {
  const sharedWeek = '2026-12-28'
  const wire = { version: 1, type: 'grocery', data: { w: sharedWeek, i: [
    ['Pears', '2', 'Produce', 0],
    ['Seltzer', '6 cans', 'Beverages', 0],
  ] } }
  const route = (data) => '#/share/grocery/' + Buffer.from(deflateSync(strToU8(JSON.stringify(data)))).toString('base64url')
  await chrome.evaluate(`location.hash = ${JSON.stringify(route(wire))}`)
  await chrome.click(row('Pears'))
  await reload()
  await chrome.wait(`(${row('Pears')})?.querySelector('input').checked`)
  await chrome.click(button('Copy items still to buy'))
  await chrome.click(button('View list'))
  await chrome.wait(`location.hash === '#/grocery?week=${sharedWeek}'`)
  await chrome.wait(row('Seltzer'))
  assert.deepEqual((await readTable('groceryLists')).find((list) => list.weekStart === sharedWeek)?.items.map((item) => item.name), ['Seltzer'])
  await chrome.evaluate(`location.hash = ${JSON.stringify(route({ ...wire, data: { w: sharedWeek, i: [['Broken']] } }))}`)
  await chrome.wait(status('This link could not be read'))
  process.stdout.write('Shared check-offs survived refresh, and copying kept the original week and unchecked items.\n')
}

async function checkRecipeGroceries() {
  const recipeRoute = `#/recipes/${recipe.id}`
  await chrome.evaluate(`location.hash = ${JSON.stringify(recipeRoute)}`)
  await chrome.click(button('Grocery list'))
  await chrome.click(button('Next week'))
  await chrome.click(button('One more serving'))
  const lemons = `[...document.querySelectorAll('dialog[open] label')].find(label => label.textContent.includes('Lemons'))`
  await chrome.click(lemons)
  await chrome.click(button('Cancel'))
  await chrome.click(button('Grocery list'))
  await chrome.wait(`(${lemons})?.querySelector('input:enabled')?.checked === false`)
  await chrome.click(button('Add 49 ingredients'))
  await chrome.click(button('View list'))
  await chrome.wait(status('49 left'))
  const nextWeekList = (await readTable('groceryLists')).find((list) => list.extras?.some((entry) => entry.recipeId === recipe.id))
  assert.equal(nextWeekList?.extras[0].servings, 5)
  assert.deepEqual(nextWeekList?.extras[0].excludedIngredientIds, ['test-Lemons'])
  assert.equal(await chrome.evaluate('location.hash'), `#/grocery?week=${nextWeekList.weekStart}`)
  await chrome.evaluate(`location.hash = ${JSON.stringify(recipeRoute)}`)
  await chrome.click(button('Grocery list'))
  await chrome.click(button('Next week'))
  await chrome.wait(button('Update 49 ingredients'))
  await chrome.wait(`(${lemons})?.querySelector('input:enabled')?.checked === false`)
  await chrome.click(button('Cancel'))
  process.stdout.write('Recipe-to-groceries kept the selected week, servings, and exclusions through cancel, save, and reopen.\n')
}

async function checkEmptyListShortcut() {
  const shortcutWeek = '2026-11-23'
  const planId = 'test-empty-shortcut-plan'
  await chrome.evaluate("location.hash = '#/settings'")
  await importBackup({
    ...fixture,
    data: {
      mealPlans: [{ ...fixture.data.mealPlans[0], id: planId, weekStart: shortcutWeek }],
      plannedMeals: [{
        ...fixture.data.plannedMeals[0], id: 'test-empty-shortcut-meal', planId, date: shortcutWeek,
      }],
    },
  })
  await chrome.evaluate(`location.hash = '#/grocery?week=${shortcutWeek}'`)
  await chrome.wait(status('No list yet'))
  await chrome.wait(artworkLoaded('shop-basket'))
  if (artifactDir) {
    await chrome.wait("document.querySelectorAll('[role=status][aria-live=polite] > div').length === 0")
    await chrome.screenshot(join(artifactDir, 'shop-empty-preview.png'))
  }
  await chrome.click(button('Build from plan'))
  await chrome.wait(status('50 left'))
  await chrome.wait(row('Frozen peas'))
  assert.equal(await chrome.evaluate('location.hash'), `#/grocery?week=${shortcutWeek}`)
  process.stdout.write('An empty grocery list built directly from its saved plan without leaving the screen.\n')
}

async function checkPinnedPreview() {
  const plannedWeek = '2026-11-30'
  const pins = {
    id: 'test-locked-dinner', planId: 'test-locked-plan', date: plannedWeek,
    mealType: 'dinner', kind: 'recipe', recipeId: recipe.id, servings: 3,
    locked: true, notes: 'Pinned from the previous plan', createdAt: fixture.exportedAt, updatedAt: fixture.exportedAt,
  }
  await chrome.evaluate("location.hash = '#/settings'")
  await importBackup({
    ...fixture,
    data: {
      mealPlans: [{ id: pins.planId, weekStart: plannedWeek, createdAt: fixture.exportedAt, updatedAt: fixture.exportedAt }],
      plannedMeals: [pins],
    },
  })
  await chrome.evaluate(`location.hash = '#/plan-week?week=${plannedWeek}&quick=1'`)
  await chrome.wait(status('Kept from your plan'))
  await chrome.click(button('Accept plan'))
  await chrome.wait(`location.hash === '#/plan/${plannedWeek}'`)
  assert.deepEqual((await readTable('plannedMeals')).find((meal) => meal.id === pins.id), pins)
  const recipes = await readTable('recipes')
  assert.equal(recipes.length, 1)
  const { timesPlanned, lastPlannedAt, updatedAt, ...content } = recipes[0]
  assert.equal(updatedAt, lastPlannedAt ?? recipe.updatedAt)
  assert.ok(timesPlanned === undefined || (Number.isInteger(timesPlanned) && timesPlanned > 0))
  assert.deepEqual({ ...content, updatedAt: recipe.updatedAt }, recipe)
  recipeBeforeBackup = recipes
  process.stdout.write('Quick planning preview and acceptance preserved a pinned meal’s identity, servings, and notes.\n')
}

async function checkNarrowLayout() {
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 320, height: 700, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }],
  })
  await chrome.evaluate("location.hash = '#/settings'")
  await chrome.click(button('Dark'))
  await chrome.wait("document.documentElement.dataset.scheme === 'dark'")
  await chrome.evaluate(`location.hash = '#/grocery?week=${week}'`)
  await chrome.wait(status('51 left'))
  await chrome.evaluate("document.documentElement.style.fontSize = '125%'")
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 320)
  await chrome.click(button('List tools'))
  await chrome.click(button('Share list'))
  await chrome.evaluate(`Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: () => Promise.reject(new DOMException('Unavailable', 'NotAllowedError')) },
  })`)
  await chrome.click(button('Copy link'))
  const text = selector('dialog[open] textarea[aria-label="Shopping text to copy"]')
  await chrome.wait(`(${text})?.value.includes('#/share/grocery/')`)
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 320)
  await chrome.wait(`(${text}).selectionStart === 0 && (${text}).selectionEnd === (${text}).value.length`)
  assert.ok(await chrome.evaluate(`[...document.querySelectorAll('dialog[open] button, dialog[open] textarea')]
    .filter((control) => control.getClientRects().length)
    .every((control) => control.getBoundingClientRect().right <= 320)`))
  if (artifactDir) await chrome.screenshot(join(artifactDir, 'share-320-preview.png'))
  await chrome.click(button('Close'))
  await chrome.evaluate("delete navigator.clipboard; document.documentElement.style.removeProperty('font-size')")
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.send('Emulation.setEmulatedMedia', { features: [] })
  process.stdout.write('320px with larger text and dark appearance passed; unavailable clipboard exposed a selectable link.\n')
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
  assert.deepEqual(await readTable('recipes'), recipeBeforeBackup)
  assert.deepEqual(await readTable('priceBook'), [price])
  await chrome.evaluate(`location.hash = '#/grocery?week=${week}'`)
  await chrome.wait(status('52 left'))
  assert.equal((await readTable('groceryLists')).filter((list) => list.weekStart === week).length, 1)
  await chrome.wait(row('Crispbread'))
  process.stdout.write('Merging an older backup restored the custom price and kept the current recipe.\n')
}

async function checkOffline() {
  const frozen = row('Frozen peas')
  await chrome.wait(frozen)
  await chrome.evaluate(`(${frozen}).scrollIntoView({ block: 'center' })`)
  assert.ok(await chrome.evaluate('window.scrollY > 500'))
  await chrome.send('Network.enable')
  await chrome.send('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  })
  await chrome.wait('navigator.onLine === false')
  await reload()
  await chrome.wait(status('52 left'))
  await chrome.wait(`(() => {
    const label = (${frozen})
    if (!label) return false
    const { left, top, height } = label.getBoundingClientRect()
    return label.contains(document.elementFromPoint(left + 26, top + height / 2))
  })()`)
  await chrome.wait(`(${row('Lemons')})?.textContent.includes('4')`)
  await chrome.click(frozen)
  await chrome.wait(status('51 left'))
  await chrome.click(row('Lemons'))
  await chrome.wait(status('50 left'))
  await reload()
  await chrome.wait(status('50 left'))
  const undo = button('Undo')
  await chrome.wait(`document.getElementById((${undo})?.getAttribute('aria-describedby'))?.textContent === 'Checked off Lemons'`)
  const { nodes } = await chrome.send('Accessibility.getFullAXTree')
  assert.ok(nodes.some((node) => node.role?.value === 'button' && node.name?.value === 'Undo' &&
    node.description?.value === 'Checked off Lemons'))
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 320, height: 760, deviceScaleFactor: 1, mobile: true,
  })
  const zoomed = await chrome.evaluate(`(() => {
    document.documentElement.style.fontSize = '200%'
    const aisle = document.querySelector('select[aria-label="Jump to aisle"]')
    const style = getComputedStyle(aisle)
    const context = document.createElement('canvas').getContext('2d')
    context.font = style.fontSize + ' ' + style.fontFamily
    const available = aisle.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    return {
      width: document.documentElement.scrollWidth,
      labelFits: context.measureText(aisle.options[aisle.selectedIndex].text).width <= available,
    }
  })()`)
  assert.deepEqual(zoomed, { width: 320, labelFits: true })
  await chrome.evaluate("document.documentElement.style.removeProperty('font-size')")
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  await chrome.evaluate(`(${undo}).focus()`)
  await chrome.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
  await chrome.wait(status('51 left'))
  await chrome.wait(`document.activeElement === (${row('Lemons')})?.querySelector('input') &&
    !document.activeElement.checked`)
  await chrome.click(row('Lemons'))
  await chrome.wait(status('50 left'))
  await chrome.click(button('Done (2)'))
  await chrome.wait(`(${frozen})?.querySelector('input').checked`)
  await chrome.wait(`(${row('Lemons')})?.querySelector('input').checked`)
  assert.deepEqual(await readTable('recipes'), recipeBeforeBackup)
  await chrome.evaluate("location.hash = '#/'")
  await chrome.wait(artworkLoaded('week-tab'))
  await chrome.wait(artworkLoaded('shop-basket'))
  await chrome.evaluate("location.hash = '#/settings'")
  const downloads = join(scratch, 'downloads')
  await mkdir(downloads)
  await chrome.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  await chrome.click(button('Export backup'))
  const backup = await waitFor(async () => {
    const name = (await readdir(downloads)).find((file) => file.endsWith('.json'))
    return name && JSON.parse(await readFile(join(downloads, name), 'utf8'))
  }, 'the exported offline backup')
  assert.deepEqual(backup.data.recipes, recipeBeforeBackup)
  assert.deepEqual(backup.data.priceBook, [price])
  assert.ok(backup.data.groceryLists.find((list) => list.weekStart === week).items.some((item) => item.name === 'Lemons' && item.checked))
  process.stdout.write('Offline reload kept the active aisle in view and let the shopper undo the last check-off. The saved recipe data survived merge and offline export.\n')
}

async function checkMissingShoppingAisle() {
  await chrome.evaluate(`location.hash = '#/grocery?week=${week}'`)
  const aisleSelector = selector('select[aria-label="Jump to aisle"]')
  await chrome.wait(aisleSelector)
  const middle = await chrome.evaluate(`(() => {
    const sections = [...document.querySelectorAll('[data-shopping-aisle]')]
    const index = Math.floor(sections.length / 2)
    const current = sections[index], next = sections[index + 1]
    window.scrollTo(0, scrollY + current.querySelector('[data-shopping-item]').getBoundingClientRect().top -
      document.querySelector('main form').parentElement.parentElement.offsetHeight - 4)
    return { current: current.dataset.shoppingAisle, next: next.dataset.shoppingAisle, scrollBefore: Math.round(scrollY) }
  })()`)
  assert.ok(middle.scrollBefore > 500)

  await checkWhileInterrupted(week, { aisle: middle.current })
  await reload()
  await chrome.wait(`document.querySelector('main progress') && ![...document.querySelectorAll('[data-shopping-aisle]')]
    .some(section => section.dataset.shoppingAisle === ${JSON.stringify(middle.current)})`)
  await chrome.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const result = await chrome.evaluate(`(() => {
    const next = [...document.querySelectorAll('[data-shopping-aisle]')]
      .find(section => section.dataset.shoppingAisle === ${JSON.stringify(middle.next)})
    const first = next?.querySelector('label')
    const r = first?.getBoundingClientRect()
    return { scrollAfter: Math.round(scrollY), nextItemVisible: Boolean(r && first.contains(
      document.elementFromPoint(r.left + 26, r.top + r.height / 2))) }
  })()`)
  const evidence = { ...middle, ...result }
  process.stdout.write(`Interrupted aisle: ${JSON.stringify(evidence)}\n`)
  if (artifactDir) await chrome.screenshot(join(artifactDir, 'interrupted-aisle.png'))
  assert.equal(result.nextItemVisible, true, 'The next aisle can be shopped after the active aisle disappears')
}

async function checkSimpleNavigation() {
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 320, height: 760, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.evaluate("location.hash = '#/';")
  await chrome.wait("document.querySelector('main h1')?.textContent === 'Today'")
  await chrome.wait(status('Open shopping list'))
  await chrome.wait(artworkLoaded('week-tab'))
  await chrome.wait(artworkLoaded('shop-basket'))
  await chrome.wait("document.querySelectorAll('[role=status][aria-live=polite] > div').length <= 2")
  if (artifactDir) {
    await chrome.wait("document.querySelectorAll('[role=status][aria-live=polite] > div').length === 0")
    await chrome.screenshot(join(artifactDir, 'today-preview.png'))
  }
  const bottomLinks = 'nav[aria-label="Main"]:not(aside nav) a'
  assert.deepEqual(await chrome.evaluate(`[...document.querySelectorAll(${JSON.stringify(bottomLinks)})].map(a => a.innerText.trim())`),
    ['Today', 'Recipes', 'Plan', 'Shop'])
  const link = (label) => `[...document.querySelectorAll('main a')].find(a => a.getClientRects().length && a.textContent.trim() === ${JSON.stringify(label)})`
  await chrome.click(link('Pick a recipe'))
  const search = selector('input[aria-label="Search recipes"]')
  await chrome.fill(search, 'synthetic shopping')
  const card = selector(`main a[href="#/recipes/${recipe.id}"]`)
  await chrome.wait(card)
  await chrome.click(button('Filters'))
  await chrome.click(button('Grill'))
  await chrome.click(button('Show 0'))
  await chrome.wait(status('Nothing matched'))
  await chrome.click(button('Clear filters'))
  await chrome.wait(card)
  assert.equal(await chrome.evaluate(`(${search}).value`), 'synthetic shopping')
  assert.equal(await chrome.evaluate('document.activeElement?.getAttribute("aria-label")'), 'Filters')
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 320)
  await chrome.click(button('Switch to picture view'))
  await chrome.click(button('Switch to compact list'))
  await chrome.click(button('Recipe tools'))
  await chrome.click(button('Collections'))
  await chrome.wait("document.querySelector('main h1')?.textContent === 'Collections'")
  await chrome.click(button('← All recipes'))
  await chrome.click(button('Add a recipe'))
  await chrome.click(selector('dialog[open] a[href="#/import"]'))
  await chrome.wait("location.hash === '#/import'")
  await chrome.evaluate("location.hash = '#/more'")
  await chrome.click(selector('main a[href="#/browser"]'))
  await chrome.wait("location.hash === '#/browser'")
  await chrome.evaluate(`location.hash = '#/plan/${week}'`)
  await chrome.wait(status('Monday'))
  const bounds = await chrome.evaluate(`(() => {
    const days = [...new Set([...document.querySelectorAll('main ol > li > div:first-child > div > h3')].map(el => el.getBoundingClientRect().top))];
    return { width: document.documentElement.scrollWidth, count: days.length };
  })()`)
  assert.deepEqual(bounds, { width: 320, count: 7 })
  if (artifactDir) await chrome.screenshot(join(artifactDir, 'agenda-preview.png'))
  await chrome.click(button('Add dinner for Monday'))
  await chrome.wait("document.querySelector('dialog[open] h2')?.textContent.startsWith('Dinner · Monday')")
  await chrome.click(button('Close'))
  await chrome.click(button('Plan tools'))
  await chrome.click(button('Nutrition'))
  await chrome.wait("document.querySelector('main h1')?.textContent === 'Nutrition'")
  await chrome.click(button('← Week'))
  await chrome.click(button('Plan tools'))
  await chrome.click(button('History'))
  await chrome.wait("document.querySelector('main h1')?.textContent === 'History'")
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  process.stdout.write('Today, the compact recipe list, import, online browsing, and the vertical agenda passed at 320px.\n')
}

async function checkCookingRecovery(base) {
  const second = {
    ...recipe,
    id: 'second-cooking-recipe',
    title: 'Synthetic second recipe',
    servings: 7,
    instructions: [{ id: 'second-step', text: 'Add the lemons and set the pot aside.', order: 1, timerMinutes: 2 }],
  }
  const singleDinner = { ...second, id: 'small-cooking-recipe', title: 'Synthetic small dinner', servings: 2 }
  await chrome.evaluate("location.hash = '#/settings'")
  await importBackup({ ...fixture, data: {
    recipes: [second, singleDinner],
    plannedMeals: [{
      ...fixture.data.plannedMeals[0], id: 'test-second-dinner', recipeId: second.id,
      date: '2026-12-08', servings: 10,
    }],
  } })
  await waitFor(async () => (await readTable('recipes')).some((entry) => entry.id === second.id),
    'the second test recipe')

  const cook = async (entry, query = '') => {
    const path = `#/recipes/${entry.id}/cook${query}`
    await chrome.evaluate(`location.hash = ${JSON.stringify(path)}`)
    await chrome.wait(`document.querySelector('h1')?.textContent === ${JSON.stringify(entry.title)}`)
    await chrome.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  }

  await cook(recipe)
  await chrome.click(button('Start'))
  await chrome.wait(button('Step 1 of 1'))
  for (let i = 0; i < 4; i++) {
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' })
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight' })
  }
  await chrome.wait(button("I'm done cooking"))
  await chrome.click(button('Back'))
  await chrome.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const backReturnsToFinalStep = await chrome.evaluate(`Boolean(${button('Step 1 of 1')})`)

  await cook(second)
  const separateRecipeStartsFresh = await chrome.evaluate(`Boolean(${button('Start')}) &&
    (${button('One fewer serving')})?.nextElementSibling?.textContent === '7'`)

  await cook(recipe)
  const originalProgressSurvives = await chrome.evaluate(`Boolean(${button('Step 1 of 1')})`)
  await cook(recipe, '?servings=9&plannedMeal=test-dinner')
  const plannedStartsFresh = await chrome.evaluate(`Boolean(${button('Start')}) &&
    (${button('One fewer serving')})?.nextElementSibling?.textContent === '9'`)

  await chrome.evaluate("location.hash = '#/recipes/missing-cooking-recipe/cook'")
  await chrome.wait("document.body.textContent.includes('That recipe is no longer in your library.')")

  assert.deepEqual({
    backReturnsToFinalStep, separateRecipeStartsFresh, originalProgressSurvives,
    plannedStartsFresh,
  }, {
    backReturnsToFinalStep: true, separateRecipeStartsFresh: true, originalProgressSurvives: true,
    plannedStartsFresh: true,
  })
  await cook(second, '?servings=10&plannedMeal=test-second-dinner')
  const cookingLemons = "Array.from(document.querySelectorAll('main label')).find(label => /lemon/i.test(label.textContent))"
  await chrome.click(cookingLemons)
  await chrome.click(button('Start'))
  await chrome.click(button('Start 2 min timer'))
  await chrome.click(button('Leave cooking mode'))
  await chrome.click(selector('ul[aria-label="Kitchen timers"] li button:first-child'))
  await chrome.wait("location.hash.includes('plannedMeal=test-second-dinner')")
  await chrome.wait(button('Step 1 of 1'))
  await chrome.evaluate('window.beforeCookingTestReload = true')
  await chrome.send('Page.reload')
  await chrome.wait(`!window.beforeCookingTestReload && (${button('Step 1 of 1')})`)
  await chrome.wait(button('Dismiss timer for Step 1 · Synthetic second recipe'))
  // A new document at the PWA start URL is different from reloading the cook route.
  await chrome.evaluate('window.beforeCookingColdStart = true')
  await chrome.send('Page.navigate', { url: `${base}?browser-cold-start=1#/` })
  await chrome.wait(`!window.beforeCookingColdStart && navigator.onLine === false &&
    location.hash.includes('plannedMeal=test-second-dinner') && (${button('Step 1 of 1')})`)
  await chrome.wait(button('Dismiss timer for Step 1 · Synthetic second recipe'))
  await chrome.click(button('Back'))
  await chrome.wait(`(${cookingLemons})?.querySelector('input')?.checked`)
  await chrome.wait(`(${button('One fewer serving')})?.nextElementSibling?.textContent === '10'`)
  process.stdout.write('Cooking recovered after extra key presses and missing recipe links, kept sessions separate, and resumed the planned meal, checked ingredient, servings, and timer after an offline cold launch.\n')

  const beforeCook = await readTable('cookEvents')
  const beforeFeedback = await readTable('feedback')
  const beforeRecipe = (await readTable('recipes')).find((entry) => entry.id === second.id)
  await chrome.click(button('Start'))
  await chrome.click(button('Next'))
  await chrome.click(button("I'm done cooking"))
  await chrome.click(button('Loved it'))
  await chrome.evaluate(`(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'plannedMeals') {
        IDBObjectStore.prototype.put = put
        window.syntheticCookWriteFailed = true
        throw new DOMException('Synthetic planned-meal write failure', 'QuotaExceededError')
      }
      return put.apply(this, args)
    }
  })()`)
  await chrome.click(button('Save'))
  await chrome.wait(`window.syntheticCookWriteFailed && (${button('Save')})`)
  const failedEventCount = (await readTable('cookEvents')).length - beforeCook.length
  process.stdout.write(`Cook save failure after history and feedback: ${JSON.stringify({ failedEventCount })}\n`)
  assert.equal(failedEventCount, 0)
  assert.deepEqual(await readTable('feedback'), beforeFeedback)
  assert.deepEqual((await readTable('recipes')).find((entry) => entry.id === second.id), beforeRecipe)
  await chrome.wait("document.body.innerText.includes('Could not save this cook')")
  const progressBeforeCommit = await chrome.evaluate("localStorage.getItem('mealhelp.cooking')")
  await chrome.click(button('Save'))
  await chrome.wait("document.body.innerText.includes('Logged.')")
  const newEvents = (await readTable('cookEvents')).filter((entry) => !beforeCook.some((old) => old.id === entry.id))
  assert.equal(newEvents.length, 1)
  assert.equal(newEvents[0].remainingServings, 8)
  const meal = (await readTable('plannedMeals')).find((entry) => entry.id === 'test-second-dinner')
  assert.equal(meal.sourceCookEventId, newEvents[0].id)
  const feedback = (await readTable('feedback')).filter((entry) => entry.cookEventId === newEvents[0].id)
  assert.equal(feedback.length, 1)
  assert.equal((await readTable('recipes')).find((entry) => entry.id === second.id).timesCooked, beforeRecipe.timesCooked + 1)
  await chrome.wait(`location.hash === '#/recipes/${second.id}'`)
  assert.equal(await chrome.evaluate(`Boolean(JSON.parse(localStorage.getItem('mealhelp.cooking') ?? '{}')
    [${JSON.stringify(JSON.stringify([second.id, 'test-second-dinner']))}])`), false)
  // Recreate a page that was stopped after IndexedDB committed but before
  // the finish screen cleared local progress or rendered the acknowledgment.
  await chrome.evaluate(`localStorage.setItem('mealhelp.cooking', ${JSON.stringify(progressBeforeCommit)})`)
  await cook(second, '?servings=10&plannedMeal=test-second-dinner')
  await chrome.click(button("I'm done cooking"))
  await chrome.click(button('Loved it'))
  await chrome.click(button('Save'))
  await chrome.wait(`location.hash === '#/recipes/${second.id}'`)
  const replayedEvents = (await readTable('cookEvents')).filter((entry) =>
    !beforeCook.some((old) => old.id === entry.id),
  )
  process.stdout.write(`Cook save replay after simulated interruption: ${JSON.stringify({ eventCount: replayedEvents.length })}\n`)
  assert.deepEqual(replayedEvents, newEvents)
  assert.equal((await readTable('feedback')).filter((entry) => entry.recipeId === second.id).length, 1)
  assert.equal((await readTable('recipes')).find((entry) => entry.id === second.id).timesCooked, beforeRecipe.timesCooked + 1)
  await cook(second, '?servings=10&plannedMeal=test-second-dinner')
  await chrome.wait(button('Start'))
  process.stdout.write('Interrupted cook logging rolled back the incomplete save and repeated an acknowledged cook without duplication.\n')

  await cook(singleDinner)
  await chrome.click(button('Start'))
  await chrome.click(button('Next'))
  await chrome.click(button("I'm done cooking"))
  await chrome.wait(`(${button('One fewer servings made')})?.nextElementSibling?.textContent === '2'`)
  await chrome.click(button('One fewer servings made'))
  const servingValues = await chrome.evaluate(`Array.from(document.querySelectorAll(
    'dialog[open] button[aria-label^="One fewer"]',
  ), button => Number(button.nextElementSibling.textContent))`)
  assert.deepEqual(servingValues, [1, 1])
  await chrome.click(button('Save'))
  await chrome.wait(`location.hash === '#/recipes/${singleDinner.id}'`)
  const smallerCook = (await readTable('cookEvents')).find((entry) =>
    entry.recipeId === singleDinner.id && entry.servingsMade === 1,
  )
  assert.equal(smallerCook?.servingsConsumed, 1)
  assert.equal(smallerCook?.remainingServings, 0)
  process.stdout.write('Cooking one serving displayed and saved one eaten with zero leftovers.\n')
  await chrome.click(button('I cooked this'))
  await chrome.click(button('Save'))
  await waitFor(async () => (await readTable('cookEvents'))
    .filter((entry) => entry.recipeId === singleDinner.id).length === 2, 'an intentional second cook from recipe details')
  process.stdout.write('The recipe detail page can still log an intentional second cook without a saved cooking session.\n')
}

async function checkFirstRun(base) {
  await chrome.close()
  chrome = await openChrome(join(scratch, 'first-run'))
  await chrome.send('Runtime.enable')
  await chrome.send('Page.enable')
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 320, height: 760, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.send('Page.navigate', { url: `${base}#/` })
  await chrome.wait(status('Start with a recipe'))
  await chrome.click(selector('main a[href="#/recipes?add=1"]'))
  const manual = `[...document.querySelectorAll('dialog[open] a')].find(link => link.textContent.includes('Type it in'))`
  await chrome.click(manual)
  await chrome.wait("document.querySelector('main h1')?.textContent === 'New recipe'")
  const details = selector('main details')
  assert.equal(await chrome.evaluate(`(${details})?.open`), false)
  await chrome.fill(selector('input#title'), 'Weeknight lemon pasta')
  await chrome.fill(selector('textarea#ingredients'), '2 lemons\n1 lb pasta')
  await chrome.fill(selector('textarea#instructions'), 'Cook the pasta and serve with lemon.')
  await chrome.click(selector('main details summary'))
  await chrome.fill(selector('textarea#notes'), 'Save some pasta water.')
  await chrome.click(selector('main details summary'))
  await chrome.click(button('Save recipe'))
  await chrome.wait("document.querySelector('main h1')?.textContent === 'Weeknight lemon pasta'")
  assert.equal((await readTable('recipes'))[0].notes, 'Save some pasta water.')
  await chrome.click(button('Grocery list'))
  await chrome.click(button('Add 2 ingredients'))
  await chrome.click(button('View list'))
  await chrome.wait(status('2 left'))
  await chrome.wait(row('Lemons'))
  await chrome.click(row('Lemons'))
  await chrome.wait(status('1 left'))
  await reload()
  await chrome.wait(status('1 left'))
  await chrome.click(button('Done (1)'))
  await chrome.wait(`(${row('Lemons')})?.querySelector('input').checked`)
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 320)
  assert.deepEqual(chrome.exceptions, [])
  await chrome.evaluate("location.hash = '#/settings'")
  const library = Array.from({ length: 61 }, (_, index) => ({
    ...recipe, id: `list-recipe-${index}`, title: `Sample recipe ${index + 1}`,
    ingredients: [], instructions: [],
  }))
  await importBackup({ ...fixture, data: { recipes: library } })
  await waitFor(async () => (await readTable('recipes')).length === 62, 'a library larger than one page')
  await chrome.evaluate("location.hash = '#/recipes'")
  const cardCount = "document.querySelectorAll('main ul > li > article a[href^=\"#/recipes/\"]').length"
  await chrome.wait(`(${cardCount}) === 60`)
  await chrome.click(button('Show 2 more'))
  await chrome.wait(`(${cardCount}) === 62`)
  process.stdout.write('The compact recipe list showed every recipe in a library larger than one page.\n')
  process.stdout.write('Fresh 320px install saved a recipe, added its groceries, and kept a check-off after reload.\n')
}

async function checkWeeklyComposition() {
  const weeklyStart = await chrome.evaluate(`(() => {
    const now = new Date()
    now.setDate(now.getDate() + 7 - ((now.getDay() + 6) % 7))
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map(part => String(part).padStart(2, '0')).join('-')
  })()`)
  const planDate = (offset) => {
    const date = new Date(weeklyStart + 'T12:00:00Z')
    date.setUTCDate(date.getUTCDate() + offset)
    return date.toISOString().slice(0, 10)
  }
  const quantities = [[1, 'kg'], [500, 'g'], [1, 'bunch']]
  const recipes = quantities.map(([quantity, unit], index) => ({
    ...recipe,
    id: `weekly-dinner-${index}`,
    title: `Weekly dinner ${index + 1}`,
    ingredients: [{
      id: `weekly-carrots-${index}`, ingredientName: 'Carrots',
      originalText: `${quantity} ${unit} carrots`, quantity, unit, groceryCategory: 'Produce',
    }],
  }))
  const pantryRecipe = {
    ...recipe, id: 'pantry-exclusion-dinner', title: 'Lemon dressing',
    ingredients: [
      { id: 'extra-oil', ingredientName: 'Olive oil', originalText: '1 cup olive oil', quantity: 1, unit: 'cup' },
      { id: 'extra-lemon', ingredientName: 'Lemon', originalText: '1 lemon', quantity: 1 },
    ],
  }
  const scheduled = recipes.map((entry, index) => ({
    ...fixture.data.plannedMeals[0], id: `planned-${entry.id}`, planId: 'composed-week',
    date: planDate(index), recipeId: entry.id,
  }))
  const priorDinner = { ...scheduled[0], id: 'prior-dinner', planId: 'prior-week', date: planDate(-1) }
  await chrome.evaluate("location.hash = '#/settings'")
  await importBackup({ ...fixture, data: {
    recipes: [...recipes, pantryRecipe],
    mealPlans: [
      { ...fixture.data.mealPlans[0], id: 'composed-week', weekStart: weeklyStart },
      { ...fixture.data.mealPlans[0], id: 'prior-week', weekStart: planDate(-7) },
    ],
    plannedMeals: [...scheduled, priorDinner, {
      ...scheduled[0], id: 'prior-dinner-leftovers', date: planDate(3), kind: 'leftover',
      sourcePlannedMealId: priorDinner.id, isLeftover: true,
    }],
  } })
  await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: false })
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 1200, height: 900, deviceScaleFactor: 1, mobile: false,
  })
  await chrome.evaluate(`location.hash = '#/plan/${weeklyStart}'`)
  await chrome.wait(status('Weekly dinner 3'))
  await chrome.click(`[...document.querySelectorAll('main [draggable="true"] button')]
    .find(candidate => candidate.textContent.includes('Weekly dinner 1'))`)
  await chrome.fill(selector('dialog[open] #servings'), '8')
  await waitFor(async () => (await readTable('plannedMeals')).some(
    (meal) => meal.id === 'planned-weekly-dinner-0' && meal.servings === 8,
  ), 'changed servings for the first dinner')
  await chrome.click(button('Close'))
  await chrome.click(button('Grocery list'))
  await chrome.wait(`location.hash === '#/grocery?week=${weeklyStart}'`)
  await chrome.wait(row('Carrots'))
  await chrome.evaluate("location.hash = '#/recipes/pantry-exclusion-dinner'")
  await chrome.click(button('Grocery list'))
  await chrome.click(button('Next week'))
  await chrome.click(`[...document.querySelectorAll('dialog[open] label')].find(label => label.textContent.includes('Olive oil'))`)
  await chrome.click(button('Add 1 ingredient'))
  await chrome.click(button('View list'))
  await chrome.wait(`location.hash === '#/grocery?week=${weeklyStart}'`)
  await chrome.wait(row('Lemon'))
  const add = selector('input[aria-label="Add or find a grocery item"]')
  await chrome.fill(add, '2 paper towels')
  await chrome.click(button('Add item'))
  await chrome.wait(row('Paper towels'))
  const list = (await readTable('groceryLists')).find((entry) => entry.weekStart === weeklyStart)
  const carrots = list.items.find((item) => item.key === 'carrot')
  assert.equal(carrots.sources.length, 3)
  assert.equal(carrots.quantities.length, 2)
  assert.ok(carrots.quantities.some(({ unit, amount }) => unit === 'kg' && amount === 2.5))
  assert.ok(carrots.quantities.some(({ unit, amount }) => unit === 'bunch' && amount === 1))
  assert.equal(list.items.filter((item) => item.manual && item.category === 'Household').length, 1)
  assert.equal(await chrome.evaluate('document.documentElement.scrollWidth'), 1200)
  if (artifactDir) await chrome.screenshot(join(artifactDir, 'desktop-weekly-trip.png'))
  assert.equal(list.items.some((item) => item.key === 'olive oil'), false)
  assert.deepEqual(list.extras[0].excludedIngredientIds, ['extra-oil'])
  await chrome.click(row('Carrots'))
  await chrome.click(row('Paper towels'))
  await chrome.wait(status('1 left'))
  await chrome.evaluate(`location.hash = '#/plan/${weeklyStart}'`)
  const mealControl = (title) => `[...document.querySelectorAll('main [draggable="true"] button')]
    .find(candidate => candidate.textContent.includes(${JSON.stringify(title)}))`
  await chrome.click(mealControl('Weekly dinner 3'))
  await chrome.click(button('Remove'))
  await chrome.wait(`!(${mealControl('Weekly dinner 3')})`)
  await chrome.click(mealControl('Weekly dinner 1'))
  await chrome.fill(selector('dialog[open] #servings'), '12')
  await waitFor(async () => (await readTable('plannedMeals')).some(
    (meal) => meal.id === 'planned-weekly-dinner-0' && meal.servings === 12,
  ), 'the mid-trip serving increase')
  await chrome.click(button('Close'))
  await chrome.click(button('Grocery list'))
  await chrome.wait(`location.hash === '#/grocery?week=${weeklyStart}'`)
  await chrome.wait(status('2 left'))
  await chrome.wait(`(${row('Carrots')})?.textContent.includes('1 kg')`)
  const changed = (await readTable('groceryLists')).find((entry) => entry.weekStart === weeklyStart)
  const changedCarrots = changed.items.find((item) => item.key === 'carrot')
  assert.deepEqual(changedCarrots.quantities, [{ amount: 3.5, unit: 'kg' }])
  assert.equal(changedCarrots.checked, false)
  assert.equal(changed.items.find((item) => item.category === 'Household').checked, true)
  assert.equal(changed.items.some((item) => item.key === 'olive oil'), false)
  process.stdout.write('Second-week workflow preserved the prior-week leftovers, excluded pantry oil, kept the household check, and reopened exactly 1 kg after the plan changed.\n')

  await chrome.evaluate("location.hash = '#/settings'")
  await importBackup(fixture, true)
  assert.deepEqual(await readTable('recipes'), [recipe])
  assert.deepEqual(await readTable('groceryLists'), [])
  process.stdout.write('Replacing a backup in the disposable profile removed the previous list and restored the exact fixture recipe.\n')
}

async function checkLongTrip(base) {
  await chrome.close()
  release = join(baseline, 'dist')
  chrome = await openChrome(join(scratch, 'long-trip-upgrade'))
  await chrome.send('Runtime.enable')
  await chrome.send('Page.enable')
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  await chrome.send('Page.navigate', { url: `${base}#/settings` })
  await importBackup(longTripFixture)
  await chrome.evaluate(`location.hash = '#/grocery?week=${longTripWeek}'`)
  const oldBuild = button("Rebuild from this week's plan")
  const currentBuild = button('Build from plan')
  await chrome.wait(`(${oldBuild}) || (${currentBuild})`)
  const olderShopping = await chrome.evaluate(`Boolean(${oldBuild})`)
  await chrome.click(olderShopping ? oldBuild : currentBuild)
  const readList = async () => (await readTable('groceryLists')).find((entry) => entry.weekStart === longTripWeek)
  await waitFor(async () => (await readList())?.items.length === 100, 'the 100-item list in the older build')
  await controlCurrentGroceryPage()
  await chrome.wait(row('Lemons'))
  if (!olderShopping) {
    await chrome.click(button('Details for Lemons'))
    await chrome.fill(selector('dialog[open] input'), '3')
    await chrome.click(button('Save'))
    await chrome.wait(`(${row('Lemons')})?.textContent.includes('3')`)
  }
  await chrome.click(row('Lemons'))
  await waitFor(async () => (await readList()).items.find((entry) => entry.name === 'Lemons')?.checked,
    'the saved check-off in the 100-item list')
  const oldList = await readList()
  assert.equal(oldList.items.length, 100)
  const oldRecipes = await readTable('recipes')
  await activateGroceryBuild(candidate)
  await chrome.wait(status('99 left'))
  assert.deepEqual(await readList(), oldList)
  assert.deepEqual(await readTable('recipes'), oldRecipes)
  const quantityEvidence = olderShopping ? 'the planned quantities' : 'an edited quantity'
  process.stdout.write(`The older build retained all 100 purchases, ${quantityEvidence}, a check-off, and exact recipe contents across upgrade.\n`)
  await chrome.click(button('Done (1)'))
  await chrome.click(row('Lemons'))
  await chrome.wait(status('100 left'))
  const input = selector('input[aria-label="Add or find a grocery item"]')
  const correct = row('Frozen pizza')
  const mistaken = row('Frozen peas')
  const tap = async (target) => {
    await chrome.wait(target)
    const point = await chrome.evaluate(`(() => {
      const target = (${target})
      const rect = target.getBoundingClientRect()
      const point = { x: rect.left + Math.min(26, rect.width / 2), y: rect.top + rect.height / 2 }
      if (!target.contains(document.elementFromPoint(point.x, point.y))) throw Error('Target is obscured')
      return point
    })()`)
    await chrome.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await chrome.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }

  await chrome.fill(input, 'frozen pizza')
  await chrome.click(button('Find Frozen pizzas on the list'))
  await chrome.wait("document.activeElement?.closest('label')?.textContent.includes('Frozen pizza')")
  await tap(correct)
  await chrome.wait(status('99 left'))

  // A search for a completed item must not silently turn it into a to-buy item.
  await chrome.fill(input, 'frozen pizza')
  await chrome.evaluate(`(${input}).form.requestSubmit()`)
  await chrome.wait(`(${input}).value === ''`)
  const correctCheckSurvivedSearch = await waitFor(async () => {
    const current = await readList()
    const kept = current.items.find((item) => item.name === 'Frozen pizzas')?.checked
    const focused = await chrome.evaluate("document.activeElement?.closest('label')?.textContent.includes('Frozen pizza')")
    return focused ? { kept, focused } : kept === false ? { kept, focused: false } : undefined
  }, 'completed-item search result')
  process.stdout.write(`100-item completed-item search: ${JSON.stringify(correctCheckSurvivedSearch)}\n`)
  assert.equal(correctCheckSurvivedSearch.kept, true, 'Searching a completed item must keep its check-off')

  await chrome.fill(input, 'frozen du')
  await chrome.wait(`document.querySelector('ul[aria-label="On your list"]')?.textContent.includes('Frozen dumplings')`)
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await chrome.wait(`(${input}).value === ''`)
  const partialLookup = {
    itemCount: (await readList()).items.length,
    focusedExisting: await chrome.evaluate("document.activeElement?.closest('label')?.textContent.includes('Frozen dumplings')"),
  }
  process.stdout.write(`100-item partial search with Enter: ${JSON.stringify(partialLookup)}\n`)
  assert.deepEqual(partialLookup, { itemCount: 100, focusedExisting: true })

  await chrome.fill(input, 'frozen')
  await chrome.wait(`document.querySelectorAll('ul[aria-label="On your list"] button').length > 1`)
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await chrome.wait("document.activeElement?.closest('ul[aria-label=\"On your list\"]')")
  assert.equal((await readList()).items.length, 100)
  await chrome.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await chrome.wait(`document.activeElement === (${input}) && (${input}).value === ''`)

  // A mobile keyboard can submit the form without a separate keydown event.
  await chrome.fill(input, 'olive oi')
  await chrome.wait(`document.querySelector('ul[aria-label="On your list"]')?.textContent.includes('Check pantry')`)
  await chrome.evaluate(`(${input}).form.requestSubmit()`)
  const pantryRow = "document.activeElement?.closest('li')"
  await chrome.wait(`(${pantryRow})?.textContent.includes('Olive oil')`)
  assert.equal((await readList()).items.find((entry) => entry.key === 'olive oil').haveIt, undefined)
  assert.equal((await readList()).items.length, 100)

  await chrome.send('Network.enable')
  await chrome.send('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  })
  await chrome.wait('navigator.onLine === false')
  await chrome.fill(input, 'frozen peas')
  await chrome.click(button('Find Frozen peas on the list'))
  await chrome.wait("document.activeElement?.closest('label')?.textContent.includes('Frozen peas')")
  await chrome.click(button('Details for Frozen peas'))
  await chrome.fill(selector('dialog[open] input'), '3')
  await chrome.click(button('Save'))
  await chrome.wait(`(${mistaken})?.textContent.includes('3')`)
  await tap(mistaken)
  await chrome.wait(status('98 left'))
  const scrollBefore = await chrome.evaluate('Math.round(scrollY)')
  assert.ok(scrollBefore > 500)
  const resumeStarted = performance.now()
  await reload()
  await chrome.wait(status('98 left'))
  await chrome.wait(button('Undo'))
  await chrome.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const resumeMs = Math.round(performance.now() - resumeStarted)
  const scrollAfter = await chrome.evaluate('Math.round(scrollY)')
  await tap(button('Undo'))
  await chrome.wait(status('99 left'))
  const afterUndo = await readList()
  const item = afterUndo.items.find((entry) => entry.name === 'Frozen peas')
  assert.equal(item.checked, false)
  assert.deepEqual(item.quantityOverride, [{ amount: 3 }])
  assert.equal(afterUndo.items.filter((entry) => entry.checked).length, 1)
  assert.equal(afterUndo.items.find((entry) => entry.name === 'Frozen pizzas').checked, true)
  await chrome.send('Network.emulateNetworkConditions', {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  })
  await chrome.wait('navigator.onLine')
  await reload()
  assert.deepEqual(await readList(), afterUndo)
  const second = await chrome.openTab(`${base}#/grocery?week=${longTripWeek}`)
  try {
    await chrome.click(mistaken)
    await chrome.wait(status('98 left'))
    await second.send('Page.bringToFront')
    await second.wait(status('98 left'))
    await second.click(button('Done (2)'))
    await second.click(button('Details for Frozen peas'))
    await second.fill(selector('dialog[open] input'), '5')
    await second.click(button('Save'))
    await waitFor(async () => (await readList()).items.find(
      (entry) => entry.name === 'Frozen peas',
    )?.quantityOverride?.[0]?.amount === 5, 'the other tab’s quantity edit')
    await chrome.send('Page.bringToFront')
    await chrome.click(button('Undo'))
    await chrome.wait(status('99 left'))
    await chrome.wait(`(${mistaken})?.textContent.includes('5')`)

    await chrome.click(mistaken)
    await chrome.wait(status('98 left'))
    await second.send('Page.bringToFront')
    await second.wait(status('98 left'))
    await second.click(mistaken)
    await second.wait(status('99 left'))
    await second.click(mistaken)
    await second.wait(status('98 left'))
    await chrome.send('Page.bringToFront')
    await chrome.wait(`!(${button('Undo')})`)
    await reload()
    await chrome.wait(status('98 left'))
    assert.equal(await chrome.evaluate(`Boolean(${button('Undo')})`), false)
    const concurrent = await readList()
    assert.equal(concurrent.items.length, 100)
    assert.equal(concurrent.items.find((entry) => entry.name === 'Frozen peas').checked, true)
    assert.deepEqual(concurrent.items.find((entry) => entry.name === 'Frozen peas').quantityOverride, [{ amount: 5 }])
    assert.equal(concurrent.items.find((entry) => entry.name === 'Frozen pizzas').checked, true)
    process.stdout.write('Concurrent Chrome tabs preserved the new quantity during Undo and rejected a stale Undo after a later check-off.\n')
  } finally {
    await second.close()
  }

  const metrics = { items: 100, scrollBefore, scrollAfter, resumeMs, undoTaps: 1 }
  process.stdout.write(`100-item offline trip: ${JSON.stringify(metrics)}\n`)
  if (artifactDir) {
    await writeFile(join(artifactDir, '100-item-metrics.json'), JSON.stringify(metrics, null, 2))
    await chrome.screenshot(join(artifactDir, '100-item-resume.png'))
  }

  // Another device can check the first visible row while the shopper is away.
  // The next row should be ready to tap, even far down a long aisle.
  const anchor = await chrome.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-shopping-aisle="Produce"] [data-shopping-item]')]
    const current = rows[17], next = rows[18]
    const toolbar = document.querySelector('main form').parentElement.parentElement
    window.scrollBy(0, current.getBoundingClientRect().top - toolbar.offsetHeight - 8)
    return { current: current.dataset.shoppingItem, next: next.dataset.shoppingItem, before: Math.round(scrollY) }
  })()`)
  assert.ok(anchor.before > 500)
  await checkWhileInterrupted(longTripWeek, { id: anchor.current })
  await reload()
  await chrome.wait(`document.querySelector('main progress') &&
    !document.querySelector('[data-shopping-aisle] [data-shopping-item="${anchor.current}"]')`)
  await chrome.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const resumed = await chrome.evaluate(`(() => {
    const next = document.querySelector('[data-shopping-aisle] [data-shopping-item="${anchor.next}"] label')
    const bounds = next.getBoundingClientRect()
    return {
      after: Math.round(scrollY),
      nextVisible: next.contains(document.elementFromPoint(bounds.left + 28, bounds.top + bounds.height / 2)),
    }
  })()`)
  process.stdout.write(`Interrupted row: ${JSON.stringify({ before: anchor.before, ...resumed })}\n`)
  assert.equal(resumed.nextVisible, true, 'The next item remains in reach when the visible anchor is checked on another device')

  // A result must keep the full ingredient name visible at large text sizes.
  const longName = 'Vollkornweizensauerteigbrot'
  await chrome.fill(input, longName)
  await chrome.click(button('Add item'))
  await chrome.wait(row(longName))
  await chrome.send('Emulation.setDeviceMetricsOverride', {
    width: 320, height: 760, deviceScaleFactor: 1, mobile: true,
  })
  await chrome.evaluate("document.documentElement.style.fontSize = '32px'; document.body.style.fontSize = '32px'")
  await chrome.fill(input, 'vollkorn')
  const resultList = selector('ul[aria-label="On your list"]')
  await chrome.wait(`(${resultList})?.textContent.includes(${JSON.stringify(longName)})`)
  const fit = await chrome.evaluate(`(() => {
    const results = ${resultList}
    const word = results.querySelector('button span')
    return {
      pageWidth: document.documentElement.scrollWidth,
      resultsFit: results.scrollWidth === results.clientWidth,
      fontSize: getComputedStyle(word).fontSize,
    }
  })()`)
  assert.deepEqual(fit, { pageWidth: 320, resultsFit: true, fontSize: '32px' })
  if (artifactDir) await chrome.screenshot(join(artifactDir, 'shopping-search-large-text.png'))
  process.stdout.write('A long grocery name and its aisle stayed readable at 320px with 200% text.\n')

  const tables = ['recipes', 'mealPlans', 'plannedMeals', 'groceryLists', 'pantryItems']
  const beforeRollback = await Promise.all(tables.map(readTable))
  await activateGroceryBuild(join(baseline, 'dist'))
  assert.deepEqual(await Promise.all(tables.map(readTable)), beforeRollback)
  process.stdout.write('A same-origin rollback to the older build preserved recipes, plan, pantry and candidate-edited grocery records.\n')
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
  await checkQuantityReview()
  await checkRecipeGroceries()
  await checkSharedTrip()
  await checkEmptyListShortcut()
  await checkPinnedPreview()
  await checkNarrowLayout()
  await mergeOlderBackup()
  await checkSimpleNavigation()
  await chrome.evaluate(`location.hash = '#/grocery?week=${week}'`)
  await chrome.wait(status('52 left'))
  await checkOffline()
  await checkMissingShoppingAisle()
  await checkCookingRecovery(base)
  const offlineLists = await readTable('groceryLists')
  await chrome.send('Network.emulateNetworkConditions', {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  })
  await chrome.wait('navigator.onLine')
  await chrome.evaluate(`location.hash = '#/grocery?week=${week}'`)
  await reload()
  assert.deepEqual(await readTable('groceryLists'), offlineLists)
  process.stdout.write('Reconnecting and reloading preserved the offline grocery records exactly.\n')
  assert.deepEqual(chrome.exceptions, [])
  await checkFirstRun(base)
  await checkWeeklyComposition()
  await checkLongTrip(base)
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
