import { Component } from '@angular/core';
import { ThemePicker } from '../../theme/theme-picker';

@Component({
  selector: 'app-settings-appearance',
  imports: [ThemePicker],
  template: `<app-theme-picker />`,
})
export class SettingsAppearance {}
