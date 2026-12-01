import { Component } from '@angular/core';
import { SharedLinks } from '../../public-copy/shared-links';

@Component({
  selector: 'app-settings-shared',
  imports: [SharedLinks],
  template: `<app-shared-links />`,
})
export class SettingsShared {}
