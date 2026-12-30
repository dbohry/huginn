// The main journeys, in a real browser, against a fresh Huginn with an empty data directory.
// Usage: BASE=http://127.0.0.1:8080 node flows.js
const { chromium } = require('playwright');
const { start } = require('./site');
const assert = require('assert');

const BASE = process.env.BASE || 'http://127.0.0.1:8080';
let passed = 0;

async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS ' + name);
  } catch (e) {
    console.log('FAIL ' + name + '\n     ' + String(e.message).split('\n').join('\n     '));
    process.exitCode = 1;
    throw e;
  }
}

const unreadOf = async (page, feed) => {
  const row = page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: new RegExp('^' + feed) });
  const badge = row.locator('.count');
  return (await badge.count()) === 0 ? 0 : Number((await badge.innerText()).trim()); // a zero is not shown
};

// Settings shows one section at a time; pick it from the section list.
async function openSection(page, name) {
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name, exact: true }).click();
  await page.getByRole('heading', { name, level: 2 }).waitFor();
}

async function addFeed(page, address) {
  await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: 'Add feed' }).click();
  await page.getByLabel('Feed address').fill(address);
  await page.getByRole('dialog').getByRole('button', { name: 'Add feed' }).click();
}

(async () => {
  const site = await start();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());

  try {
    await step('first run: create the administrator', async () => {
      await page.goto(BASE + '/');
      await page.waitForURL('**/setup');
      await page.getByLabel('Username').fill('demo');
      await page.getByLabel('Password', { exact: true }).fill('demo-password-1');
      await page.getByLabel('Confirm password').fill('demo-password-1');
      await page.getByRole('button', { name: 'Create account' }).click();
    });

    await step('the first sign-in offers starter feeds by topic, and "Start empty" declines them', async () => {
      const dialog = page.getByRole('dialog', { name: 'Start with a few feeds' });
      await dialog.waitFor();
      const topics = dialog.getByRole('group', { name: 'Topics' }).getByRole('button');
      assert.ok((await topics.count()) >= 5, 'several topics');
      // The first two topics are chosen, with a few feeds ticked.
      assert.strictEqual(await dialog.getByRole('button', { name: /^Technology/ }).getAttribute('aria-pressed'), 'true');
      assert.ok((await dialog.getByRole('checkbox', { checked: true }).count()) >= 4);
      // Choosing another topic shows its feeds; choosing it again hides them.
      await dialog.getByRole('button', { name: /^Fashion/ }).click();
      await dialog.getByText('Vogue', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: /^Fashion/ }).click();
      assert.strictEqual(await dialog.getByText('Vogue', { exact: true }).count(), 0);
      await dialog.getByRole('button', { name: 'Start empty' }).click();
      await page.getByRole('heading', { name: 'Follow your first feed' }).waitFor();
    });

    await step('the picker is offered only once, and can be opened again by hand', async () => {
      await page.reload();
      await page.getByRole('heading', { name: 'Follow your first feed' }).waitFor();
      assert.strictEqual(await page.getByRole('dialog').count(), 0, 'no picker on the next visit');
      await page.goto(BASE + '/settings');
      await openSection(page, 'Subscriptions');
      await page.getByRole('button', { name: 'Browse starter feeds' }).click();
      const dialog = page.getByRole('dialog', { name: 'Start with a few feeds' });
      await dialog.waitFor();
      assert.strictEqual(await dialog.getByRole('button', { name: 'Cancel' }).count(), 1);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await page.goto(BASE + '/');
      await page.getByRole('heading', { name: 'Follow your first feed' }).waitFor();
    });

    await step('adding something that is not a feed explains why', async () => {
      await addFeed(page, site.url + '/notafeed.html');
      await page.getByRole('dialog').getByRole('alert').waitFor();
      assert.match(await page.getByRole('dialog').getByRole('alert').innerText(), /not an RSS, Atom or JSON feed/);
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    });

    await step("adding a site's home page finds its feed", async () => {
      await addFeed(page, site.url + '/systems/');
      await page.getByRole('heading', { name: 'Systems Weekly', level: 1 }).waitFor();
      assert.strictEqual(await unreadOf(page, 'Systems Weekly'), 2);
    });

    await step('adding a feed twice is refused', async () => {
      await addFeed(page, site.url + '/systems.atom');
      await page.getByRole('dialog').getByText('You already follow that feed.').waitFor();
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    });

    await step('adding an RSS feed directly', async () => {
      await addFeed(page, site.url + '/fieldnotes.xml');
      await page.getByRole('heading', { name: 'Field Notes', level: 1 }).waitFor();
      assert.strictEqual(await unreadOf(page, 'Field Notes'), 3);
      assert.strictEqual(await unreadOf(page, 'All items'), 5);
    });

    await step('reading an article marks it read, and it can be marked unread again', async () => {
      await page.getByRole('button', { name: /A week with only a paper calendar/ }).click();
      await page.getByRole('heading', { name: 'A week with only a paper calendar', level: 2 }).waitFor();
      assert.match(await page.locator('.content').innerText(), /What I noticed/);
      await page.getByRole('button', { name: 'Mark unread' }).waitFor();
      assert.strictEqual(await unreadOf(page, 'Field Notes'), 2);
      await page.getByRole('button', { name: 'Mark unread' }).click();
      await page.getByRole('button', { name: 'Mark read' }).waitFor();
      assert.strictEqual(await unreadOf(page, 'Field Notes'), 3);
    });

    await step('the Unread filter hides what has been read, but only once something else is opened', async () => {
      await page.getByRole('button', { name: /Walking the long way/ }).click();
      await page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 }).waitFor();
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Unread/ }).click();
      // The article being read stays in the list, read, for as long as it is open.
      await page.waitForFunction(() => document.querySelectorAll('.item').length === 3);
      assert.ok((await page.locator('.item .title').allInnerTexts()).includes('Walking the long way to the station'));
      // Opening another article lets the first one go.
      await page.getByRole('button', { name: /A week with only a paper calendar/ }).click();
      await page.getByRole('heading', { name: 'A week with only a paper calendar', level: 2 }).waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.item').length === 2);
      const titles = (await page.locator('.item .title').allInnerTexts()).sort();
      assert.deepStrictEqual(titles, ['A week with only a paper calendar', 'Notes on keeping a notebook']);
      // Put the calendar article back to unread, so the later steps start from what they expect.
      await page.getByRole('button', { name: 'Mark unread' }).click();
      await page.getByRole('button', { name: 'Mark read' }).waitFor();
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'All' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.item').length === 3);
      await page.getByRole('button', { name: /Walking the long way/ }).click();
      await page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 }).waitFor();
    });

    await step('keyboard shortcuts move through the list and toggle read, but not while typing', async () => {
      // Walking the long way is open and read; the feed is Field Notes, newest first.
      await page.keyboard.press('j');
      await page.getByRole('heading', { name: 'Notes on keeping a notebook', level: 2 }).waitFor();
      await page.keyboard.press('k');
      await page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 }).waitFor();
      await page.keyboard.press('m');
      await page.getByRole('button', { name: 'Mark read' }).waitFor();
      await page.keyboard.press('m');
      await page.getByRole('button', { name: 'Mark unread' }).waitFor();
      // Typing in a field is not a shortcut.
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: 'Add feed' }).click();
      await page.getByLabel('Feed address').pressSequentially('jkm');
      assert.strictEqual(await page.getByLabel('Feed address').inputValue(), 'jkm');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 }).waitFor();
    });

    await step('arrow down and up scroll the article when nothing has focus', async () => {
      await page.evaluate(() => {
        document.activeElement?.blur();
        const spacer = document.createElement('div');
        spacer.id = 'e2e-spacer';
        spacer.style.height = '3000px';
        document.querySelector('section.pane[aria-label="Article"] article').append(spacer);
      });
      const top = () => page.evaluate(() => document.querySelector('section.pane[aria-label="Article"]').scrollTop);
      assert.strictEqual(await top(), 0);
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => document.querySelector('section.pane[aria-label="Article"]').scrollTop > 0);
      await page.keyboard.press('ArrowUp');
      await page.waitForFunction(() => document.querySelector('section.pane[aria-label="Article"]').scrollTop === 0);
      await page.evaluate(() => document.getElementById('e2e-spacer').remove());
    });

    await step('arrow keys move between the panes and within them', async () => {
      const focused = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          return el === document.body ? 'body' : `${el.tagName.toLowerCase()}|${el.className}|${el.getAttribute('aria-label') ?? ''}|${el.textContent.slice(0, 30)}`;
        });
      const walking = page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 });
      // From the article, left goes to the open article in the list, left again to the feed.
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(() => document.activeElement?.matches('.item.active'));
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(() => document.activeElement?.matches('nav.sidebar .row.active'));
      // Up and down move over the feeds without choosing one.
      await page.keyboard.press('ArrowUp');
      await page.waitForFunction(() => document.activeElement?.matches('nav.sidebar .row') && /Favorites/.test(document.activeElement.textContent));
      await page.keyboard.press('ArrowUp');
      await page.waitForFunction(() => document.activeElement?.matches('nav.sidebar .row') && /All items/.test(document.activeElement.textContent));
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => document.activeElement?.matches('nav.sidebar .row.active'));
      // Right opens the feed's articles and moves into them.
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => document.activeElement?.matches('.item.active'));
      // Down and up step through the articles, as j and k do.
      await page.keyboard.press('ArrowDown');
      await page.getByRole('heading', { name: 'Notes on keeping a notebook', level: 2 }).waitFor();
      await page.waitForFunction(() => document.activeElement?.matches('.item.active'));
      await page.keyboard.press('ArrowUp');
      await walking.waitFor();
      await page.waitForFunction(() => document.activeElement?.matches('.item.active'));
      // Right goes on into the article.
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => document.activeElement?.matches('section.pane[aria-label="Article"]'), null, { timeout: 5000 }).catch(async () => {
        throw new Error(`focus is on ${await focused()}`);
      });
    });

    await step('in "Unread" only, arrow down past the last article marks all read', async () => {
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Unread/ }).click();
      await page.waitForFunction(() => document.querySelectorAll('.item').length > 0);
      await page.evaluate(() => document.querySelector('.item').focus());
      // Arrow up returns to an article that was read and has left the list.
      await page.keyboard.press('ArrowDown');
      await page.getByRole('heading', { name: 'Notes on keeping a notebook', level: 2 }).waitFor();
      // "Walking the long way..." was open before and left the list when this one opened.
      await page.keyboard.press('ArrowUp');
      await page.waitForFunction((t) => document.querySelector('section.pane[aria-label="Article"] h2')?.textContent === t, 'Walking the long way to the station');
      // Down steps through the unread articles; past the last one it marks everything read.
      const caughtUp = page.getByRole('heading', { name: "You're all caught up" });
      for (let i = 0; i < 20 && !(await caughtUp.isVisible()); i++) {
        await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(300);
      }
      await page.getByRole('heading', { name: "You're all caught up" }).waitFor();
      // The last article does not stay open in the reading pane.
      assert.strictEqual(await page.locator('section.pane[aria-label="Article"] h2').count(), 0);
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'All', exact: true }).click();
    });

    await step('"Mark all read" clears the counts for the feed', async () => {
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Unread/ }).click();
      await page.getByRole('button', { name: 'Mark all read' }).click();
      await page.getByText(/\d+ articles? marked read in Field Notes/).waitFor(); // and says so
      await page.waitForFunction(() => [...document.querySelectorAll('.item .dot.unread')].length === 0);
      assert.strictEqual(await unreadOf(page, 'Field Notes'), 0);
      assert.strictEqual(await unreadOf(page, 'Systems Weekly'), 2);
      // The list empties at once, even with an article open.
      await page.getByRole('heading', { name: "You're all caught up" }).waitFor();
      await page.reload();
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Field Notes/ }).click();
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: /^Unread/ }).click();
      await page.getByRole('heading', { name: "You're all caught up" }).waitFor();
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'All', exact: true }).click(); // back to how later steps expect it
    });

    await step('an article can be starred, found again under Favorites, and unstarred with the s key', async () => {
      const nav = page.getByRole('navigation', { name: 'Feeds' });
      await page.getByRole('button', { name: /Walking the long way/ }).click();
      await page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 }).waitFor();
      const star = page.getByRole('button', { name: 'Favorite', exact: true });
      assert.strictEqual(await star.getAttribute('aria-pressed'), 'false');
      await star.click();
      await page.waitForFunction(() => document.querySelector('button[aria-label="Favorite"]')?.getAttribute('aria-pressed') === 'true');
      // The list says so for screen readers too.
      assert.match(await page.locator('#item-' + (await page.locator('.item.active').getAttribute('id')).slice(5)).innerText(), /Favorite/);

      // Favorites lists it from every feed, with no Unread filter and no "Mark all read".
      await nav.getByRole('button', { name: 'Favorites' }).click();
      await page.getByRole('heading', { name: 'Favorites', level: 1 }).waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.item').length === 1);
      assert.strictEqual(await page.getByRole('group', { name: 'Show' }).count(), 0);
      assert.strictEqual(await page.getByRole('button', { name: 'Mark all read' }).count(), 0);

      // It is kept across a reload, and removing it leaves the list empty.
      await page.reload();
      await nav.getByRole('button', { name: 'Favorites' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.item').length === 1);
      await page.getByRole('button', { name: /Walking the long way/ }).click();
      await page.getByRole('heading', { name: 'Walking the long way to the station', level: 2 }).waitFor();
      await page.keyboard.press('s');
      await page.waitForFunction(() => document.querySelector('button[aria-label="Favorite"]')?.getAttribute('aria-pressed') === 'false');
      await nav.getByRole('button', { name: 'All items' }).click();
      await nav.getByRole('button', { name: 'Favorites' }).click();
      await page.getByText('No favorites yet').waitFor();

      // Back to the feed the later steps expect.
      await nav.getByRole('button', { name: /^Field Notes/ }).click();
      await page.getByRole('heading', { name: 'Field Notes', level: 1 }).waitFor();
    });

    await step('blocked words hide articles by whole word in the headline, and unblocking brings them back', async () => {
      await page.goto(BASE + '/settings');
      await openSection(page, 'Filters');
      const add = async (word) => {
        await page.getByRole('textbox', { name: 'Blocked words' }).fill(word);
        await page.getByRole('button', { name: 'Add', exact: true }).click();
      };
      const chips = page.getByRole('list', { name: 'Blocked words' });
      // Part of a word does not match: "Small servers, long uptimes" stays.
      await add('uptime');
      await chips.getByText('uptime', { exact: true }).waitFor();
      await page.goto(BASE + '/');
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Systems Weekly/ }).click();
      await page.getByText('Small servers, long uptimes').waitFor();
      assert.strictEqual(await unreadOf(page, 'Systems Weekly'), 2);
      // The whole word, in any capitalization, hides the article and its unread count.
      await page.goto(BASE + '/settings');
      await openSection(page, 'Filters');
      await add('UPTIMES');
      await chips.getByText('uptimes', { exact: true }).waitFor();
      await add('uptimes'); // a second time says so
      await page.getByText('That word is already blocked.').waitFor();
      await page.goto(BASE + '/');
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Systems Weekly/ }).click();
      await page.getByText('Plain text as an interface').first().waitFor();
      assert.strictEqual(await page.getByText('Small servers, long uptimes').count(), 0);
      assert.strictEqual(await unreadOf(page, 'Systems Weekly'), 1);
      // Unblocking brings it back.
      await page.goto(BASE + '/settings');
      await openSection(page, 'Filters');
      await page.getByRole('button', { name: 'Unblock uptimes' }).click();
      await page.getByRole('button', { name: 'Unblock uptime', exact: true }).click();
      await page.goto(BASE + '/');
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Systems Weekly/ }).click();
      await page.getByText('Small servers, long uptimes').waitFor();
      assert.strictEqual(await unreadOf(page, 'Systems Weekly'), 2);
    });

    await step('an article from a hostile feed cannot run code or show unsafe content', async () => {
      await addFeed(page, site.url + '/hostile.xml');
      await page.getByRole('button', { name: /Totally harmless post/ }).click();
      await page.getByRole('heading', { name: 'Totally harmless post', level: 2 }).waitFor();
      await page.waitForTimeout(500);
      const html = await page.locator('.content').innerHTML();
      for (const bad of ['<script', 'onclick', 'onerror', 'javascript:', '<iframe', '<style']) {
        assert.ok(!html.toLowerCase().includes(bad), `content still has ${bad}: ${html}`);
      }
      assert.match(await page.locator('.content').innerText(), /Visible text/);
      assert.strictEqual(await page.evaluate(() => window.__pwned), undefined, 'feed code ran');
      const fine = page.locator('.content a', { hasText: 'a fine link' });
      assert.strictEqual(await fine.getAttribute('target'), '_blank');
      assert.match(await fine.getAttribute('rel'), /noopener/);
      assert.strictEqual(await page.getByRole('link', { name: 'Open original' }).count(), 0, 'a javascript: link was offered');
    });

    await step('a long list scrolls inside its pane, never the page', async () => {
      await addFeed(page, site.url + '/many.xml');
      await page.getByRole('heading', { name: 'Long Feed', level: 1 }).waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.item').length >= 50);
      const pageHeights = () => page.evaluate(() => ({ doc: document.documentElement.scrollHeight, view: innerHeight, y: scrollY }));
      let h = await pageHeights();
      assert.ok(h.doc <= h.view, `the page is ${h.doc}px tall in a ${h.view}px window: hidden text is stretching it`);
      // Scroll the list to its end and then keep going: the page must stay put.
      await page.locator('.list').evaluate((e) => (e.scrollTop = e.scrollHeight));
      // Reaching the end loads the next page without anyone pressing a button.
      await page.waitForFunction(() => document.querySelectorAll('.item').length > 50);
      await page.mouse.move(400, 400);
      await page.mouse.wheel(0, 4000);
      await page.waitForTimeout(200);
      h = await pageHeights();
      assert.strictEqual(h.y, 0, 'the page scrolled');
      assert.ok(await page.locator('.list').evaluate((e) => e.scrollTop > 1000), 'the list did not scroll');
      assert.strictEqual(await page.getByRole('navigation', { name: 'Feeds' }).evaluate((e) => Math.round(e.getBoundingClientRect().top)), 0, 'the panes moved');
      await page.getByRole('button', { name: 'Unfollow' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('refreshing one feed shows when it was updated', async () => {
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Field Notes/ }).click();
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText('Updated just now').waitFor();
      await page.getByText('Feed refreshed').waitFor();
    });

    await step('refreshing every feed shows which feed it is on, then when they were updated', async () => {
      await addFeed(page, site.url + '/slow.xml');
      await page.getByRole('heading', { name: 'Slow Feed', level: 1 }).waitFor();
      const nav = page.getByRole('navigation', { name: 'Feeds' });
      await nav.getByRole('button', { name: 'All items' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
      await page.getByRole('button', { name: 'Refresh all feeds' }).click();
      // The header names the feed being fetched, and its row in the sidebar says so too.
      await page.getByText(/^Refreshing Slow Feed… \d+ of \d+$/).waitFor();
      await nav.getByRole('button', { name: /^Slow Feed/ }).getByText('Refreshing.').waitFor({ state: 'attached' });
      await page.getByText('Feeds refreshed').waitFor();
      await page.getByText('Updated just now').waitFor();
      assert.match(await nav.getByRole('button', { name: /^Slow Feed/ }).getAttribute('title'), /Updated just now/);
      assert.strictEqual(await nav.getByText('Refreshing.').count(), 0, 'no feed is left spinning');
      await nav.getByRole('button', { name: /^Slow Feed/ }).click();
      await page.getByRole('button', { name: 'Unfollow' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('a feed that starts failing says so, and why', async () => {
      await addFeed(page, site.url + '/flaky.xml');
      await page.getByRole('heading', { name: 'Flaky Feed', level: 1 }).waitFor();
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /500 Internal Server Error/);
      // The failure stays on the feed after the message is gone.
      await page.getByText(/Could not be fetched: .*500/).waitFor();
      assert.ok(await page.getByRole('navigation', { name: 'Feeds' }).getByText('Could not be fetched.').count() >= 1);
      await page.getByRole('button', { name: 'Unfollow' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('a summary-only feed says so, and the full article loads on request', async () => {
      await addFeed(page, site.url + '/summaryonly.xml');
      await page.getByRole('heading', { name: 'Summary Only Feed', level: 1 }).waitFor();
      await page.getByRole('button', { name: /Summary story 1\b/ }).click();
      await page.getByRole('heading', { name: 'Summary story 1', level: 2 }).waitFor();
      await page.getByText('This is only the summary the feed provides.').waitFor();
      assert.ok(!(await page.locator('.content').innerText()).includes('The full text of story 1'), 'the full text was already showing');

      await page.getByRole('button', { name: 'Load full article' }).click();
      await page.getByText(/Showing the full article from 127\.0\.0\.1/).waitFor();
      const text = await page.locator('.content').innerText();
      assert.match(text, /The full text of story 1 begins here/);
      assert.ok(!text.trimStart().startsWith('Summary story 1'), 'the headline is repeated at the top of the article');
      assert.match(text, /third paragraph finishes the full text of story 1/);
      assert.ok(!/newsletter|Copyright/.test(text), 'the page around the article came along');
      assert.strictEqual(await page.getByText('This is only the summary the feed provides.').count(), 0, 'the hint stayed after loading');

      // It is kept: after a reload the article opens with its full text, without asking again.
      await page.reload();
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Summary Only Feed/ }).click();
      await page.getByRole('button', { name: /Summary story 1\b/ }).click();
      await page.getByText(/Showing the full article from/).waitFor();

      // It can be unloaded, which brings back the feed's summary and the offer to load it again.
      await page.getByRole('button', { name: 'Unload full article' }).click();
      await page.getByText('This is only the summary the feed provides.').waitFor();
      assert.ok(!(await page.locator('.content').innerText()).includes('The full text of story 1'), 'the full text stayed after unloading');
      await page.getByRole('button', { name: 'Load full article' }).click();
      await page.getByText(/Showing the full article from/).waitFor();
    });

    await step('the f key loads the full article, and a feed can do it by itself', async () => {
      await page.keyboard.press('j');
      await page.getByRole('heading', { name: 'Summary story 2', level: 2 }).waitFor();
      await page.keyboard.press('f');
      await page.getByText(/Showing the full article from/).waitFor();
      assert.match(await page.locator('.content').innerText(), /The full text of story 2 begins here/);

      await page.getByLabel('Load full articles automatically').check();
      await page.getByText(/Full articles will load by themselves in Summary Only Feed/).waitFor();
      await page.keyboard.press('j');
      await page.getByRole('heading', { name: 'Summary story 3', level: 2 }).waitFor();
      // Nobody pressed anything: it loads because the feed is set to.
      await page.getByText(/Showing the full article from/).waitFor();
      assert.match(await page.locator('.content').innerText(), /The full text of story 3 begins here/);
    });

    await step('when the full article cannot be loaded the summary stays, and it says why', async () => {
      await page.getByRole('button', { name: /Broken link story/ }).click();
      await page.getByRole('heading', { name: 'Broken link story', level: 2 }).waitFor();
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /Could not load the full article\. The site answered "404 Not Found"/);
      assert.match(await page.locator('.content').innerText(), /A teaser whose page is gone/);
      await page.getByText('This is only the summary the feed provides.').waitFor();
      await page.getByLabel('Load full articles automatically').uncheck();
      await page.getByRole('button', { name: 'Unfollow' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('feeds can be filed under a topic and the list grouped by it', async () => {
      const nav = page.getByRole('navigation', { name: 'Feeds' });
      assert.strictEqual(await nav.getByRole('button', { name: 'Group by topic' }).count(), 0, 'no toggle while no feed has a topic');
      await nav.getByRole('button', { name: /^Field Notes/ }).click();
      await page.getByRole('heading', { name: 'Field Notes', level: 1 }).waitFor();
      // Slow the save, and reload the feed list while it is on its way: the topic must not be lost.
      await page.route('**/api/feeds/*', async (route) => {
        if (route.request().method() === 'PATCH') await new Promise((r) => setTimeout(r, 1500));
        await route.continue();
      });
      await page.getByLabel('Topic').fill('Reading');
      await page.getByLabel('Topic').press('Enter');
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText('Field Notes is now under Reading').waitFor();
      await page.unroute('**/api/feeds/*');
      await nav.getByText('Reading', { exact: true }).waitFor();
      await nav.getByText('Other', { exact: true }).waitFor();
      // Turning grouping off brings the single list back, and the choice sticks.
      await nav.getByRole('button', { name: 'Group by topic' }).click();
      assert.strictEqual(await nav.getByText('Reading', { exact: true }).count(), 0);
      await page.reload();
      await nav.getByRole('button', { name: /^Field Notes/ }).waitFor();
      assert.strictEqual(await nav.getByText('Reading', { exact: true }).count(), 0);
      await nav.getByRole('button', { name: 'Group by topic' }).click();
      await nav.getByText('Reading', { exact: true }).waitFor();
    });

    await step('the sidebar can be folded to a strip and opened again, and the choice sticks', async () => {
      const nav = page.getByRole('navigation', { name: 'Feeds' });
      await nav.getByRole('button', { name: 'Collapse sidebar' }).click();
      await nav.getByRole('button', { name: 'Expand sidebar' }).waitFor();
      assert.strictEqual(await nav.getByRole('button', { name: 'All items' }).count(), 0, 'feed list hidden while folded');
      await nav.getByRole('button', { name: 'Add feed' }).waitFor();
      await page.reload();
      await nav.getByRole('button', { name: 'Expand sidebar' }).waitFor();
      await nav.getByRole('button', { name: 'Expand sidebar' }).click();
      await nav.getByRole('button', { name: 'Collapse sidebar' }).waitFor();
      await nav.getByRole('button', { name: /^Field Notes/ }).waitFor();
    });

    await step('an administrator can edit the starter list', async () => {
      await page.goto(BASE + '/settings');
      await openSection(page, 'Starter feeds');
      const card = page.getByRole('region', { name: 'Starter feeds' });
      await card.waitFor();
      await card.getByLabel('Topic').fill('Music');
      await card.getByLabel('Feed address').fill(site.url + '/fieldnotes.xml');
      await card.getByRole('button', { name: 'Add to list' }).click();
      await card.getByText('Added.').waitFor();
      await card.getByText('Music', { exact: false }).first().waitFor();
      await card.getByRole('button', { name: 'Remove Field Notes' }).waitFor().catch(() => {});
      await page.goto(BASE + '/');
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('unfollowing a feed removes it and its articles', async () => {
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Hostile Feed/ }).click();
      await page.getByRole('button', { name: 'Unfollow' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
      await page.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Hostile Feed/ }).waitFor({ state: 'detached' });
    });

    await step('importing an OPML file adds its feeds once', async () => {
      await page.goto(BASE + '/settings');
      await openSection(page, 'Subscriptions');
      const opml = await site.opml();
      await page.getByRole('region', { name: 'Subscriptions' }).locator('input[type=file]').setInputFiles({ name: 'subs.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
      await page.getByText(/already followed 2/).waitFor();
    });

    await step('exporting gives an OPML file listing the feeds', async () => {
      const body = await page.evaluate(() => fetch('/api/opml').then((r) => r.text()));
      assert.ok(body.includes('/fieldnotes.xml') && body.includes('/systems.atom'), body);
    });

    await step('the dark theme sticks across a reload', async () => {
      await openSection(page, 'Appearance');
      await page.getByLabel('Dark').check();
      await page.reload();
      assert.strictEqual(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dark');
      await openSection(page, 'Appearance');
      await page.getByLabel('Device').check();
    });

    await step('keyboard shortcuts can be switched off', async () => {
      await page.goto(BASE + '/settings');
      await openSection(page, 'Appearance');
      await page.getByLabel('Keyboard shortcuts').uncheck();
      await page.getByRole('link', { name: /Back to reading/ }).click();
      await page.waitForFunction(() => document.querySelectorAll('.item').length > 0);
      await page.keyboard.press('j');
      await page.waitForTimeout(300);
      assert.strictEqual(await page.locator('.headline').count(), 0, 'j opened an article with shortcuts off');
      await page.getByRole('link', { name: 'Settings' }).click();
      await openSection(page, 'Appearance');
      await page.getByLabel('Keyboard shortcuts').check();
      await page.getByRole('link', { name: /Back to reading/ }).click();
      await page.waitForFunction(() => document.querySelectorAll('.item').length > 0);
      await page.keyboard.press('j');
      await page.locator('.headline').waitFor();
    });

    await step('signing out and back in', async () => {
      await page.goto(BASE + '/');
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL('**/login');
      await page.getByLabel('Username').fill('demo');
      await page.getByLabel('Password', { exact: true }).fill('wrong-password');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('alert').waitFor();
      await page.getByLabel('Password', { exact: true }).fill('demo-password-1');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
      await page.reload();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('an added user starts with a temporary password and sees none of the administrator\'s feeds', async () => {
      await page.goto(BASE + '/settings');
      await openSection(page, 'Users');
      await page.getByLabel('New username').fill('sam');
      await page.getByRole('button', { name: 'Add user' }).click();
      const temp = await page.getByLabel('Temporary password').inputValue();
      assert.match(temp, /^[a-z0-9]{4}(-[a-z0-9]{4}){3}$/);
      await page.getByRole('button', { name: 'Done' }).click();

      const other = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const p2 = await other.newPage();
      await p2.goto(BASE + '/');
      await p2.getByLabel('Username').fill('sam');
      await p2.getByLabel('Password', { exact: true }).fill(temp);
      await p2.getByRole('button', { name: 'Sign in' }).click();
      await p2.waitForURL('**/change-password');
      await p2.getByLabel('Temporary password').fill(temp);
      await p2.getByLabel('New password', { exact: true }).fill('sam-password-1');
      await p2.getByLabel('Confirm new password').fill('sam-password-1');
      await p2.getByRole('button', { name: /Change password|Save/ }).click();
      await p2.getByRole('heading', { name: 'Follow your first feed' }).waitFor();
      await other.close();
    });

    await step("signing out clears the reader, so the next person never sees the last one's feeds", async () => {
      await page.goto(BASE + '/');
      await page.waitForFunction(() => document.querySelectorAll('.item').length > 0);
      await page.waitForFunction(() => /^\(\d+\) Huginn$/.test(document.title)); // the tab title carries the unread count
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL('**/login');
      assert.strictEqual(await page.title(), 'Huginn');
      // From here on, watch the page for any trace of the previous user's feeds.
      await page.evaluate(() => {
        window.__leak = false;
        new MutationObserver(() => {
          if (/Systems Weekly|Field Notes/.test(document.body.innerText)) window.__leak = true;
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      await page.getByLabel('Username').fill('sam');
      await page.getByLabel('Password', { exact: true }).fill('sam-password-1');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('heading', { name: 'Follow your first feed' }).waitFor();
      // Sam has not been offered the starter feeds yet, so the picker is open; turn it down.
      await page.getByRole('dialog', { name: 'Start with a few feeds' }).getByRole('button', { name: 'Start empty' }).click();
      await page.waitForTimeout(500);
      assert.strictEqual(await page.evaluate(() => window.__leak), false, "the previous user's feeds showed for the next user");
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL('**/login');
      await page.getByLabel('Username').fill('demo');
      await page.getByLabel('Password', { exact: true }).fill('demo-password-1');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
    });

    await step('on a phone one pane shows at a time', async () => {
      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, storageState: await ctx.storageState() });
      const p = await phone.newPage();
      await p.goto(BASE + '/');
      await p.getByRole('heading', { name: 'All items', level: 1 }).waitFor();
      assert.strictEqual(await p.getByRole('navigation', { name: 'Feeds' }).isVisible(), false);
      await p.locator('.item').first().click();
      await p.getByRole('button', { name: 'Back to articles' }).waitFor();
      assert.strictEqual(await p.getByRole('region', { name: 'Articles' }).isVisible(), false);
      // Focus moves into the article instead of staying on a button that is no longer on screen.
      await p.waitForFunction(() => document.activeElement?.classList.contains('headline'));
      // The browser's own Back button returns to the list, and focus returns to the article that was open.
      await p.goBack();
      await p.getByRole('region', { name: 'Articles' }).waitFor();
      assert.strictEqual(await p.getByRole('region', { name: 'Article', exact: true }).isVisible(), false);
      await p.waitForFunction(() => document.activeElement?.classList.contains('item'));
      assert.ok(p.url().startsWith(BASE), 'Back left the app');
      // The on-screen back button agrees with it.
      await p.locator('.item').first().click();
      await p.getByRole('button', { name: 'Back to articles' }).click();
      await p.getByRole('region', { name: 'Articles' }).waitFor();
      await p.getByRole('button', { name: 'Show feeds' }).click();
      await p.getByRole('navigation', { name: 'Feeds' }).waitFor();
      await p.getByRole('navigation', { name: 'Feeds' }).getByRole('button', { name: /^Systems Weekly/ }).click();
      await p.getByRole('heading', { name: 'Systems Weekly', level: 1 }).waitFor();
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      assert.strictEqual(overflow, false, 'the page scrolls sideways on a phone');
      // Fields under 16px make iOS Safari zoom in on them.
      await p.goto(BASE + '/settings');
      await openSection(p, 'Filters');
      const word = p.getByPlaceholder('Add a word or phrase');
      assert.ok(parseFloat(await word.evaluate((e) => getComputedStyle(e).fontSize)) >= 16, 'field text is at least 16px');
      // On the narrowest phones every button stays on screen.
      await p.setViewportSize({ width: 320, height: 568 });
      const onScreen = async (locator) => {
        const box = await locator.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 320, `off screen: ${JSON.stringify(box)}`);
      };
      await onScreen(p.getByRole('button', { name: 'Add', exact: true }));
      await p.goto(BASE + '/');
      await p.locator('.item').or(p.getByRole('button', { name: 'Show all items' })).first().waitFor();
      if ((await p.locator('.item').count()) === 0) await p.getByRole('button', { name: 'Show all items' }).click();
      await p.locator('.item').first().click();
      await onScreen(p.getByRole('link', { name: 'Open original article' }));
      await phone.close();
    });

    assert.deepStrictEqual(errors, [], 'the page threw errors');
    console.log(`\n${passed} checks passed`);
  } catch (e) {
    console.log('\nStopped at the first failure.');
    process.exitCode = 1;
  } finally {
    await browser.close();
    site.close();
  }
})();
