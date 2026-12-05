import { type Routes, type UrlMatchResult, type UrlSegment } from '@angular/router';
import { startOnGuard } from './home/start-on';
import { Launch } from './launch/launch';
import { panesWide, readerPanesMatcher } from './reader/panes-route';
import { UnknownRoute } from './unknown-route';

/**
 * `/` (the capture note) and `/n/<id>` (any note) are one route, so
 * moving between them reuses the launch screen instead of rebuilding it.
 */
export function launchMatcher(segments: UrlSegment[]): UrlMatchResult | null {
  if (segments.length === 0) return { consumed: [] };
  if (segments.length === 2 && segments[0].path === 'n') {
    return { consumed: segments, posParams: { id: segments[1] } };
  }
  return null;
}

export const routes: Routes = [
  // Eager, not lazy: launch must never wait on a chunk (DESIGN.md, Editor).
  // A cold open of / goes where Start on says (#219); a new note unless chosen.
  { matcher: launchMatcher, component: Launch, canActivate: [startOnGuard] },
  { path: 'home', loadComponent: () => import('./home/home').then((m) => m.Home) },
  { path: 'browse', loadComponent: () => import('./browse/browse').then((m) => m.Browse) },
  {
    path: 'browse/:lens',
    loadComponent: () => import('./browse/browse').then((m) => m.Browse),
  },
  {
    path: 'right-now',
    loadComponent: () => import('./reminders/right-now').then((m) => m.RightNow),
  },
  // Habits (#324), a module: its one screen.
  {
    path: 'habits',
    loadComponent: () => import('./habits/habits').then((m) => m.Habits),
  },
  {
    path: 'map',
    loadComponent: () => import('./map/garden-map').then((m) => m.GardenMap),
  },
  {
    path: 'map/timeline',
    data: { layout: 'timeline' },
    loadComponent: () => import('./map/garden-map').then((m) => m.GardenMap),
  },
  {
    path: 'map/n/:id',
    loadComponent: () => import('./map/neighborhood-map').then((m) => m.NeighborhoodMap),
  },
  {
    path: 'activity',
    loadComponent: () => import('./claude/activity').then((m) => m.Activity),
  },
  {
    path: 'reading',
    loadComponent: () => import('./reading/reading').then((m) => m.Reading),
  },
  { path: 'history', loadComponent: () => import('./history/history').then((m) => m.History) },
  {
    path: 'oauth/authorize',
    loadComponent: () => import('./claude/authorize').then((m) => m.Authorize),
  },
  // Settings as pages (#290): the list, `/settings/<page>`, and old
  // anchors (`/settings#downloads`) sent on to their page.
  {
    path: 'settings',
    loadComponent: () => import('./settings/settings-shell').then((m) => m.SettingsShell),
    loadChildren: () => import('./settings/settings.routes').then((m) => m.SETTINGS_ROUTES),
  },
  {
    path: 'kitchen',
    loadComponent: () => import('./kitchen/kitchen-week').then((m) => m.KitchenWeek),
  },
  // Kitchen's tabs (#220), before a day, which they are not.
  {
    path: 'kitchen/shopping',
    loadComponent: () => import('./kitchen/kitchen-shopping').then((m) => m.KitchenShopping),
  },
  {
    path: 'kitchen/recipes',
    loadComponent: () => import('./kitchen/kitchen-recipes').then((m) => m.KitchenRecipes),
  },
  {
    path: 'kitchen/pantry',
    loadComponent: () => import('./kitchen/kitchen-pantry').then((m) => m.KitchenPantry),
  },
  // Kitchen's ingredients (#392 stage 2b, 2026-12-05), from Recipes.
  {
    path: 'kitchen/ingredients',
    loadComponent: () => import('./kitchen/kitchen-ingredients').then((m) => m.KitchenIngredients),
  },
  {
    path: 'kitchen/:day',
    loadComponent: () => import('./kitchen/kitchen-week').then((m) => m.KitchenWeek),
  },
  // From READER_PANES_MIN the Reader is panes (#289, 2026-11-16; two
  // since 2026-11-22): its lists, Folders, an article and the caught-up
  // page are one route there, so opening an article keeps the list
  // beside it. Under it, the routes below, as before.
  {
    matcher: readerPanesMatcher,
    canMatch: [panesWide],
    loadComponent: () => import('./reader/reader-panes').then((m) => m.ReaderPanes),
  },
  // The Reader opens on All (#220); its folders are a tab of their own.
  {
    path: 'reader',
    loadComponent: () => import('./reader/reader-list').then((m) => m.ReaderList),
  },
  {
    path: 'reader/folders',
    loadComponent: () => import('./reader/reader').then((m) => m.Reader),
  },
  {
    path: 'reader/feeds',
    loadComponent: () => import('./reader/reader-feeds').then((m) => m.ReaderFeeds),
  },
  {
    path: 'reader/downloads',
    loadComponent: () => import('./reader/reader-downloads').then((m) => m.ReaderDownloads),
  },
  {
    path: 'reader/f/:folder',
    loadComponent: () => import('./reader/reader-list').then((m) => m.ReaderList),
  },
  {
    path: 'reader/s/:feedId',
    loadComponent: () => import('./reader/reader-list').then((m) => m.ReaderList),
  },
  {
    path: 'reader/a/:id',
    loadComponent: () => import('./reader/reader-article').then((m) => m.ReaderArticle),
  },
  {
    path: 'reader/done',
    loadComponent: () => import('./reader/reader-done').then((m) => m.ReaderDone),
  },
  // Podcasts (#245), a module of its own: Latest, Shows (a grid, #246),
  // the shows by folder, the Queue (#249), a show's page, an episode,
  // and Add a podcast.
  {
    path: 'podcasts',
    loadComponent: () => import('./podcasts/podcasts-latest').then((m) => m.PodcastsLatest),
  },
  {
    path: 'podcasts/shows',
    loadComponent: () => import('./podcasts/podcasts-shows').then((m) => m.PodcastsShows),
  },
  {
    path: 'podcasts/folders',
    loadComponent: () => import('./podcasts/podcasts-folders').then((m) => m.PodcastsFolders),
  },
  {
    path: 'podcasts/queue',
    loadComponent: () => import('./podcasts/podcasts-queue').then((m) => m.PodcastsQueue),
  },
  {
    path: 'podcasts/add',
    loadComponent: () => import('./podcasts/podcasts-add').then((m) => m.PodcastsAdd),
  },
  {
    path: 'podcasts/s/:feedId',
    loadComponent: () => import('./podcasts/podcast-show').then((m) => m.PodcastShow),
  },
  {
    path: 'podcasts/e/:id',
    loadComponent: () => import('./podcasts/podcast-episode').then((m) => m.PodcastEpisode),
  },
  // Share to Mossgoblin (2026-11-14): what the share sheet sent, kept
  // on the device, and the ways to file it.
  { path: 'share', loadComponent: () => import('./share/share').then((m) => m.Share) },
  {
    path: 'dev-sign-in',
    loadComponent: () => import('./dev-sign-in/dev-sign-in').then((m) => m.DevSignIn),
  },
  // A note's public copy (2026-11-26) is the Worker's page: handed back
  // to the network if a service worker from before served the app here.
  {
    path: 's/:id',
    loadComponent: () => import('./public-copy/public-page-route').then((m) => m.PublicPageRoute),
  },
  // A path this version does not know may be one a newer version does.
  { path: '**', component: UnknownRoute },
];
