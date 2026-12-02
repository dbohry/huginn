import { api, ApiError, type Feed, type Item, type ItemDetail } from './api';
import { appearance } from './appearance.svelte';
import { ui } from './ui.svelte';

/** On a narrow screen only one pane shows at a time. */
export type Pane = 'feeds' | 'list' | 'article';

export type Toast = { id: number; text: string; kind: 'info' | 'error' };

const message = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How often the open page quietly looks for new articles. The server fetches each feed every 30 minutes. */
const POLL_MS = 2 * 60 * 1000;

class Reader {
  feeds = $state<Feed[]>([]);
  items = $state<Item[]>([]);
  next = $state('');
  /** The feed being read, or null for every feed. */
  feedId = $state<number | null>(null);
  /** Remembered in this browser, see appearance. */
  unreadOnly = $state(appearance.unreadOnly);
  /** Showing only the articles marked as favorites, from every feed. */
  favorites = $state(false);
  selectedId = $state<number | null>(null);
  selected = $state<ItemDetail | null>(null);
  pane = $state<Pane>('list');
  /** The "Add a feed" dialog. It lives here so the first-run screen can open it too. */
  addOpen = $state(false);
  /** The starter feeds picker. It opens by itself at a new user's first sign-in, and from the sidebar. */
  starterOpen = $state(false);

  loadingList = $state(false);
  loadingMore = $state(false);
  loadingItem = $state(false);
  loadingFull = $state(false);
  private fullAbort: AbortController | null = null;
  refreshing = $state(false);
  refreshingFeedId = $state<number | null>(null);
  /** How many feeds the refresh of every feed set out to fetch, for "3 of 12". */
  refreshTotal = $state(0);
  /** Bumped each time refreshing every feed succeeds, so the refresh button can show it finished. */
  refreshedAt = $state(0);
  /** Why the list could not be loaded, or "". Offered with a Retry button. */
  listError = $state('');
  toast = $state<Toast | null>(null);
  announcement = $state('');

  totalUnread = $derived(this.feeds.reduce((n, f) => n + f.unread, 0));
  /** When any feed was last fetched, in Unix seconds, or null if none has been. */
  lastFetchedAt = $derived(this.feeds.reduce<number | null>((t, f) => (f.lastFetchedAt !== null && (t === null || f.lastFetchedAt > t) ? f.lastFetchedAt : t), null));
  /** The feed the server is fetching for a refresh of every feed, if any. */
  fetchingFeed = $derived(this.feeds.find((f) => f.refresh === 'fetching') ?? null);
  /** Feeds still to be fetched in a refresh of every feed, the one being fetched included. */
  refreshLeft = $derived(this.feeds.filter((f) => f.refresh !== '').length);
  currentFeed = $derived(this.feeds.find((f) => f.id === this.feedId) ?? null);
  title = $derived(this.favorites ? 'Favorites' : this.currentFeed ? this.currentFeed.title : 'All items');
  /** "Unread only" applies to feeds, not to favorites: a favorite is kept whether or not it was read. */
  listUnreadOnly = $derived(this.unreadOnly && !this.favorites);
  selectedIndex = $derived(this.items.findIndex((i) => i.id === this.selectedId));
  canGoPrevious = $derived(this.selectedIndex > 0);
  canGoNext = $derived(this.selectedIndex >= 0 && (this.selectedIndex < this.items.length - 1 || this.next !== ''));

  // Bumped by every list or article load, so a slow answer to an old request is ignored.
  private listToken = 0;
  private feedsToken = 0;
  private itemToken = 0;
  // Bumped by reset(), so work started for a user who has since signed out stops.
  private generation = 0;
  private toastId = 0;
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  constructor() {
    // The phone's Back button, and a swipe back, move between the panes.
    if (typeof window !== 'undefined') {
      addEventListener('popstate', (e) => {
        const was = this.pane;
        this.pane = (e.state as { pane?: Pane } | null)?.pane ?? 'list';
        if (was === 'article' && this.pane !== 'article') this.dropReadSelection();
      });
      // Coming back to a tab that has been in the background looks for news straight away.
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && this.pollTimer !== undefined) void this.poll();
      });
    }
  }

  private query(after?: string) {
    return { feedId: this.feedId, unreadOnly: this.listUnreadOnly, starred: this.favorites, after };
  }

  async init() {
    // On a phone the feeds menu sits one history entry beneath the list, so the browser's own
    // back swipe (from the screen edge) from the list opens the menu instead of leaving the app.
    if (ui.narrow) {
      const pane = (history.state as { pane?: Pane } | null)?.pane;
      if (!pane) {
        history.replaceState({ pane: 'feeds' }, '', location.pathname);
        history.pushState({ pane: 'list' }, '', location.pathname);
      } else if (pane === 'feeds') {
        // A load always starts on the list, as it does without a saved state.
        history.pushState({ pane: 'list' }, '', location.pathname);
      } else if (pane === 'article') {
        // The article is gone after a load; fall back to the list.
        history.replaceState({ pane: 'list' }, '', location.pathname);
      }
      this.pane = 'list';
    }
    this.startPolling();
    await Promise.all([this.loadFeeds(), this.loadItems()]);
  }

  private startPolling() {
    if (this.pollTimer === undefined) this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
  }

  private stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  /**
   * Quietly looks for new articles. It never shows errors or a spinner. Unread counts always update.
   * The list is replaced only when it still shows just the first page, so a reader who has scrolled
   * on or loaded more is not disturbed; they get a note instead.
   */
  async poll() {
    if (this.polling || document.hidden || this.loadingList || this.loadingMore || this.refreshing || this.refreshingFeedId !== null) return;
    const generation = this.generation;
    const token = this.listToken;
    const feedsToken = ++this.feedsToken;
    const shown = this.items.length;
    this.polling = true;
    try {
      const [{ feeds }, page] = await Promise.all([api.feeds(), api.items(this.query())]);
      // Ignore the answer if the user signed out or changed the list while it was on its way.
      if (generation !== this.generation || token !== this.listToken || this.loadingList) return;
      if (feedsToken === this.feedsToken) this.feeds = feeds;
      const known = new Set(this.items.map((i) => i.id));
      const fresh = page.items.filter((i) => !known.has(i.id)).length;
      if (fresh === 0) return;
      if (!this.next || shown <= page.items.length) {
        // Only the first page is loaded (or everything fits in it): swap it in place.
        this.items = this.keepOpen(page.items);
        this.next = page.next;
        this.listError = '';
      } else {
        this.notify(`${plural(fresh, 'new article', 'new articles')}. Refresh the list to see ${fresh === 1 ? 'it' : 'them'}.`);
      }
    } catch {
      // A missed poll is not worth interrupting anyone; the next one tries again.
    } finally {
      this.polling = false;
    }
  }

  /** Forgets everything. Called when the user signs out, so the next person sees none of it. */
  reset() {
    this.stopPolling();
    this.polling = false;
    this.generation++;
    this.listToken++;
    this.itemToken++;
    clearTimeout(this.toastTimer);
    this.feeds = [];
    this.items = [];
    this.left = [];
    this.next = '';
    this.feedId = null;
    this.unreadOnly = appearance.unreadOnly;
    this.favorites = false;
    this.selectedId = null;
    this.selected = null;
    this.pane = 'list';
    this.addOpen = false;
    this.starterOpen = false;
    this.fullAbort?.abort();
    this.fullAbort = null;
    this.loadingList = this.loadingMore = this.loadingItem = this.loadingFull = this.refreshing = false;
    this.refreshTotal = 0;
    this.refreshingFeedId = null;
    this.listError = '';
    this.toast = null;
    this.announcement = '';
  }


  notify(text: string, kind: Toast['kind'] = 'info') {
    clearTimeout(this.toastTimer);
    this.toast = { id: ++this.toastId, text, kind };
    this.toastTimer = setTimeout(() => (this.toast = null), kind === 'error' ? 7000 : 4000);
  }

  dismissToast() {
    clearTimeout(this.toastTimer);
    this.toast = null;
  }


  async loadFeeds() {
    const token = ++this.feedsToken;
    try {
      const { feeds } = await api.feeds();
      // An answer to an older request must not undo a newer one, or a change just saved.
      if (token === this.feedsToken) this.feeds = feeds;
    } catch (e) {
      this.listError = message(e);
    }
  }

  /**
   * Starts the list again from the newest article. `keepOpened` is false when nothing should stay behind.
   * `quiet` skips the loading state, so a list that is already showing (or an empty-state message) does not flash.
   */
  async loadItems(keepOpened = true, quiet = false) {
    const token = ++this.listToken;
    if (!quiet) this.loadingList = true;
    try {
      const page = await api.items(this.query());
      if (token !== this.listToken) return;
      this.items = keepOpened ? this.keepOpen(page.items) : page.items;
      this.next = page.next;
      this.listError = '';
    } catch (e) {
      if (token === this.listToken) this.listError = message(e);
    } finally {
      if (token === this.listToken) this.loadingList = false;
    }
  }

  /**
   * With "Unread only" on, a list from the server leaves out the article being read, because it is now read.
   * It stays where it was until another article is opened, so put it back.
   */
  private keepOpen(fresh: Item[]): Item[] {
    if (!this.listUnreadOnly || this.selectedId === null || fresh.some((i) => i.id === this.selectedId)) return fresh;
    const at = this.items.findIndex((i) => i.id === this.selectedId);
    const open = this.items[at];
    if (!open || open.unread || (this.feedId !== null && open.feedId !== this.feedId)) return fresh;
    const kept = [...fresh];
    kept.splice(Math.min(at, kept.length), 0, open);
    return kept;
  }

  async retry() {
    this.listError = '';
    await Promise.all([this.loadFeeds(), this.loadItems()]);
  }

  async more() {
    if (!this.next || this.loadingMore) return;
    const token = this.listToken;
    this.loadingMore = true;
    try {
      const page = await api.items(this.query(this.next));
      if (token !== this.listToken) return;
      this.items = [...this.items, ...page.items];
      this.next = page.next;
    } catch (e) {
      this.notify(message(e), 'error');
    } finally {
      this.loadingMore = false;
    }
  }


  private pushPane(pane: Pane) {
    this.pane = pane;
    if (ui.narrow) history.pushState({ pane }, '', location.pathname);
  }

  /** Shows the list. On a phone this goes back a step, so the Back button and this agree. */
  goList() {
    this.dropReadSelection();
    const pane = (history.state as { pane?: Pane } | null)?.pane;
    if (!ui.narrow) this.pane = 'list';
    else if (pane === 'article') history.back();
    else if (pane !== 'list') this.pushPane('list');
    else this.pane = 'list';
  }

  /** Shows the feeds menu. On a phone it is the history entry below the list, so this goes back to it. */
  showFeeds() {
    if (ui.narrow && (history.state as { pane?: Pane } | null)?.pane === 'list') history.back();
    else this.pushPane('feeds');
  }

  /** Shows the open article's pane (on a phone it replaces the list). */
  showArticle() {
    if (this.selectedId !== null && this.pane !== 'article') this.pushPane('article');
  }

  async chooseFeed(id: number | null) {
    this.feedId = id;
    this.favorites = false;
    this.left = [];
    this.goList();
    await this.loadItems();
  }

  /** Shows the articles marked as favorites. */
  async chooseFavorites() {
    this.feedId = null;
    this.favorites = true;
    this.left = [];
    this.goList();
    await this.loadItems();
  }

  async setUnreadOnly(value: boolean) {
    this.unreadOnly = value;
    this.left = [];
    appearance.setUnreadOnly(value);
    await this.loadItems();
  }

  /** With "Unread only" on, an article that has been read leaves the list once it is no longer the selected one. */
  private dropReadSelection(keepId: number | null = null) {
    if (!this.listUnreadOnly || this.selectedId === null || this.selectedId === keepId) return;
    const id = this.selectedId;
    const index = this.items.findIndex((i) => i.id === id);
    const item = this.items[index];
    if (item && !item.unread) {
      // Remembered, so arrow up can come back to it.
      this.left.push({ item: { ...item }, index });
      this.items = this.items.filter((i) => i.id !== id);
    }
  }

  /** Articles that "Unread only" dropped after being read, most recent last. */
  private left: { item: Item; index: number }[] = [];

  async open(item: Item, keepCurrent = false) {
    if (!keepCurrent) this.dropReadSelection(item.id);
    const token = ++this.itemToken;
    // A full article still loading for the previous one must not hold this one up.
    this.fullAbort?.abort();
    this.loadingFull = false;
    this.selectedId = item.id;
    if (this.pane !== 'article') this.pushPane('article');
    this.loadingItem = true;
    try {
      const { item: detail } = await api.item(item.id);
      if (token !== this.itemToken) return;
      this.selected = detail;
      // A feed set to load full articles does it as soon as one is opened.
      if (this.feeds.find((f) => f.id === detail.feedId)?.fullText) void this.loadFull();
      if (item.unread) await this.setRead(item.id, true);
    } catch (e) {
      if (token === this.itemToken) this.notify(message(e), 'error');
    } finally {
      if (token === this.itemToken) this.loadingItem = false;
    }
  }

  /** Loads the open article's full text from its own page, once. A failure is shown and the summary stays. */
  async loadFull() {
    const current = this.selected;
    if (!current || current.fullText || !current.url || this.loadingFull) return;
    const id = current.id;
    const token = this.itemToken;
    const abort = new AbortController();
    this.fullAbort = abort;
    this.loadingFull = true;
    this.announcement = 'Loading the full article';
    try {
      const { item: detail } = await api.loadFullText(id, abort.signal);
      // Only if the same article is still open, and keep a read or unread change made meanwhile.
      if (token === this.itemToken && this.selected?.id === id) {
        this.selected = { ...detail, unread: this.selected.unread };
        this.announcement = 'The full article is loaded';
      }
    } catch (e) {
      if (!abort.signal.aborted && this.selected?.id === id) this.notify(message(e), 'error');
    } finally {
      // Only the load that is still current may clear the flag.
      if (this.fullAbort === abort) {
        this.fullAbort = null;
        this.loadingFull = false;
      }
    }
  }

  /** Drops the open article's full text and goes back to what the feed gave. */
  async unloadFull() {
    const current = this.selected;
    if (!current || !current.fullText || this.loadingFull) return;
    const id = current.id;
    const token = this.itemToken;
    try {
      const { item: detail } = await api.unloadFullText(id);
      if (token === this.itemToken && this.selected?.id === id) {
        this.selected = { ...detail, unread: this.selected.unread };
        this.announcement = 'Back to the feed’s version of the article';
      }
    } catch (e) {
      if (this.selected?.id === id) this.notify(message(e), 'error');
    }
  }

  /** Turns loading full articles automatically on or off for a feed. */
  async setFeedFullText(id: number, on: boolean) {
    const feed = this.feeds.find((f) => f.id === id);
    if (!feed) return;
    try {
      const { feed: updated } = await api.setFeedFullText(id, on);
      this.feedsToken++;
      const current = this.feeds.find((f) => f.id === id);
      if (current) current.fullText = updated.fullText;
      this.notify(on ? `Full articles will load by themselves in ${feed.title}` : `Stopped loading full articles in ${feed.title}`);
      if (on && this.selected?.feedId === id) void this.loadFull();
    } catch (e) {
      this.notify(message(e), 'error');
    }
  }

  /** Opens the next or previous article in the list, loading more when the list runs out. */
  async step(delta: 1 | -1) {
    if (this.pane === 'feeds') return;
    let from = this.selectedIndex;
    // In "Unread only" the article just before this one may have left the list: bring it back.
    const back = this.left.at(-1);
    if (delta < 0 && this.listUnreadOnly && from !== -1 && back && back.index === from) {
      this.left.pop();
      if (!this.items.some((i) => i.id === back.item.id)) {
        this.items = [...this.items.slice(0, from), back.item, ...this.items.slice(from)];
        await this.open(back.item, true);
        return;
      }
    }
    if (from === -1) from = delta > 0 ? -1 : this.items.length;
    let to = from + delta;
    if (to >= this.items.length && this.next) {
      await this.more();
    }
    if (to < 0 || to >= this.items.length) return;
    await this.open(this.items[to]);
  }


  async toggleRead() {
    const current = this.items.find((i) => i.id === this.selectedId) ?? this.selected;
    if (!current) return;
    await this.setRead(current.id, current.unread);
    this.announcement = current.unread ? 'Marked read' : 'Marked unread';
  }

  /** Adds the open article to the favorites, or takes it out. */
  async toggleStarred() {
    const current = this.items.find((i) => i.id === this.selectedId) ?? this.selected;
    if (!current) return;
    const starred = !current.starred;
    await this.setStarred(current.id, starred);
    this.announcement = starred ? 'Added to favorites' : 'Removed from favorites';
  }

  /** Marks one article as a favorite or not, here and on the server. */
  async setStarred(id: number, starred: boolean) {
    const apply = (value: boolean) => {
      const item = this.items.find((i) => i.id === id);
      if (item) item.starred = value;
      if (this.selected?.id === id) this.selected.starred = value;
    };
    apply(starred);
    try {
      await api.setStarred(id, starred);
    } catch (e) {
      apply(!starred);
      this.notify(message(e), 'error');
    }
  }

  /** Marks one article read or unread, here and on the server. */
  async setRead(id: number, read: boolean) {
    const was = this.items.find((i) => i.id === id)?.unread ?? this.selected?.unread;
    if (was === undefined || was === !read) return;
    this.applyRead(id, read);
    try {
      await api.setRead(id, read);
    } catch (e) {
      this.applyRead(id, !read);
      this.notify(message(e), 'error');
    }
  }

  private applyRead(id: number, read: boolean) {
    const item = this.items.find((i) => i.id === id);
    if (item) {
      item.unread = !read;
      const feed = this.feeds.find((f) => f.id === item.feedId);
      if (feed) feed.unread = Math.max(0, feed.unread + (read ? -1 : 1));
    }
    if (this.selected?.id === id) this.selected.unread = !read;
  }

  async markAllRead() {
    const scope = this.currentFeed ? this.currentFeed.title : 'all feeds';
    try {
      const { marked } = await api.readAll(this.feedId);
      this.notify(marked === 0 ? `Nothing unread in ${scope}` : `${plural(marked, 'article', 'articles')} marked read in ${scope}`);
      await Promise.all([this.loadFeeds(), this.loadItems(false)]); // marking everything read empties Unread, the open article too
      if (this.selected && (this.feedId === null || this.selected.feedId === this.feedId)) {
        if (this.unreadOnly) {
          // Everything left the list, so the article that was open has nowhere to stay.
          this.selected = null;
          this.selectedId = null;
          if (this.pane === 'article') this.goList();
          return;
        }
        this.selected.unread = false;
        const open = this.items.find((i) => i.id === this.selected?.id);
        if (open) open.unread = false;
      }
    } catch (e) {
      this.notify(message(e), 'error');
    }
  }


  async refresh() {
    if (this.refreshing) return;
    const generation = this.generation;
    this.refreshing = true;
    this.announcement = 'Refreshing feeds';
    try {
      const { feeds } = await api.refreshAll();
      this.refreshTotal = feeds;
      // The server works in the background and says which feed it is on: follow it until it is done.
      // New articles are loaded each time another feed has finished.
      const deadline = Date.now() + 3 * 60 * 1000;
      let left = feeds;
      await this.loadFeeds();
      while (generation === this.generation && this.refreshLeft > 0 && Date.now() < deadline) {
        await sleep(1000);
        if (generation !== this.generation) return;
        await this.loadFeeds();
        if (this.refreshLeft < left) {
          left = this.refreshLeft;
          await this.loadItems(true, true);
        }
      }
      if (generation !== this.generation) return;
      await Promise.all([this.loadFeeds(), this.loadItems(true, true)]);
      this.refreshedAt = Date.now();
      this.notify('Feeds refreshed');
    } catch (e) {
      this.notify(message(e), 'error');
    } finally {
      if (generation === this.generation) {
        this.refreshing = false;
        this.refreshTotal = 0;
      }
    }
  }

  /** Fetches one feed now, then reloads what the page shows. A failure is shown and also kept on the feed. */
  async refreshFeed(id: number) {
    if (this.refreshingFeedId !== null) return;
    const generation = this.generation;
    this.refreshingFeedId = id;
    this.announcement = 'Refreshing this feed';
    let failure = '';
    try {
      await api.refreshFeed(id);
    } catch (e) {
      failure = message(e);
    }
    await Promise.all([this.loadFeeds(), this.loadItems(true, true)]);
    if (generation !== this.generation) return;
    this.refreshingFeedId = null;
    if (failure) this.notify(failure, 'error');
    else this.notify('Feed refreshed');
  }

  /** Subscribes to a feed. Throws an ApiError with a message for the form to show. */
  async addFeed(url: string) {
    const { feed } = await api.addFeed(url);
    await Promise.all([this.loadFeeds(), this.loadItems()]);
    this.notify(`Following ${feed.title}`);
    return feed;
  }

  async removeFeed(id: number) {
    const title = this.feeds.find((f) => f.id === id)?.title ?? 'the feed';
    try {
      await api.deleteFeed(id);
      if (this.feedId === id) this.feedId = null;
      if (this.selected?.feedId === id) {
        this.selected = null;
        this.selectedId = null;
      }
      await Promise.all([this.loadFeeds(), this.loadItems()]);
      this.notify(`Unfollowed ${title}`);
    } catch (e) {
      this.notify(message(e), 'error');
    }
  }

  /** Files a feed under a topic ("" for none). */
  async setFeedCategory(id: number, category: string) {
    const feed = this.feeds.find((f) => f.id === id);
    if (!feed || feed.category === category.trim()) return;
    try {
      const { feed: updated } = await api.setFeedCategory(id, category);
      this.feedsToken++; // a reload that started before this save would bring the old topic back
      // The list may have been reloaded while saving, so write to the current object, not the one found earlier.
      const current = this.feeds.find((f) => f.id === id);
      if (current) current.category = updated.category;
      this.notify(updated.category ? `${feed.title} is now under ${updated.category}` : `${feed.title} has no topic now`);
    } catch (e) {
      this.notify(message(e), 'error');
    }
  }

  /** The topics in use, for suggesting when filing a feed. */
  topics = $derived([...new Set(this.feeds.map((f) => f.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)));

  /** Called after the blocked words change: reloads the feeds' counts and the list now. */
  async reloadNow() {
    await Promise.all([this.loadFeeds(), this.loadItems()]);
  }

  /** Called after an OPML import: new feeds appear as they are fetched. */
  async reloadSoon() {
    const generation = this.generation;
    for (const wait of [1500, 5000, 10000]) {
      await sleep(wait);
      if (generation !== this.generation) return;
      await Promise.all([this.loadFeeds(), this.loadItems()]);
    }
  }
}

export const reader = new Reader();
