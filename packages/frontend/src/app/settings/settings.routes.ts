import { inject } from '@angular/core';
import { type CanActivateFn, Router, type Routes } from '@angular/router';
import { OLD_ANCHORS } from './settings-pages';

/** `/settings#downloads` and the rest, from before #290: on to the section's page. */
export const oldAnchorGuard: CanActivateFn = (route) => {
  const page = route.fragment ? OLD_ANCHORS[route.fragment] : undefined;
  return page ? inject(Router).createUrlTree(['/settings', page]) : true;
};

const loadAppearance = () => import('./pages/appearance.page').then((m) => m.SettingsAppearance);

/**
 * The pages under the Settings shell (#290): `/settings` is the list
 * (and, beside it on a wide screen, the first page), `/settings/<id>`
 * one page, and an id this version does not know the list.
 */
export const SETTINGS_ROUTES: Routes = [
  { path: '', pathMatch: 'full', canActivate: [oldAnchorGuard], loadComponent: loadAppearance },
  { path: 'appearance', loadComponent: loadAppearance },
  {
    path: 'start-on',
    loadComponent: () => import('./pages/start-on.page').then((m) => m.SettingsStartOn),
  },
  {
    path: 'modules',
    loadComponent: () => import('./pages/modules.page').then((m) => m.SettingsModules),
  },
  {
    path: 'templates',
    loadComponent: () => import('./pages/templates.page').then((m) => m.SettingsTemplates),
  },
  {
    path: 'assistants',
    loadComponent: () => import('./pages/assistants.page').then((m) => m.SettingsAssistants),
  },
  {
    path: 'notifications',
    loadComponent: () => import('./pages/notifications.page').then((m) => m.SettingsNotifications),
  },
  {
    path: 'device',
    loadComponent: () => import('./pages/device.page').then((m) => m.SettingsDevice),
  },
  {
    path: 'shared',
    loadComponent: () => import('./pages/shared.page').then((m) => m.SettingsShared),
  },
  {
    path: 'account',
    loadComponent: () => import('./pages/account.page').then((m) => m.SettingsAccount),
  },
  { path: '**', redirectTo: '' },
];
