// Spec-support helpers; never imported from production code.
import { computed, signal } from '@angular/core';
import {
  type HabitsConfig,
  type KitchenConfig,
  type ModuleId,
  habitsConfig,
  kitchenConfig,
  moduleOn,
} from '@mossgoblin/schema';
import type { PushState } from '../push/push.service';
import type { SettingsApi } from '../theme/theme-sync.service';

/** A stand-in ModulesService: every module at its default until set (#126). */
export class FakeModules {
  private readonly stored = signal<Partial<Record<ModuleId, boolean>>>({});
  readonly projects = computed(() => this.on('projects'));
  readonly kitchen = computed(() => this.on('kitchen'));
  readonly reader = computed(() => this.on('reader'));
  readonly podcasts = computed(() => this.on('podcasts'));
  readonly habits = computed(() => this.on('habits'));
  readonly habitsSetting = signal<Partial<HabitsConfig>>({});
  readonly habitsConfig = computed(() => habitsConfig(this.habitsSetting()));
  configureHabits = vi.fn((change: Partial<HabitsConfig>) =>
    this.habitsSetting.update((c) => ({ ...c, ...change })),
  );
  readonly config = signal<Partial<KitchenConfig>>({});
  readonly kitchenConfig = computed(() => kitchenConfig(this.config()));
  readonly loaded = signal(true);
  configureKitchen = vi.fn((change: Partial<KitchenConfig>) =>
    this.config.update((c) => ({ ...c, ...change })),
  );
  on(id: ModuleId): boolean {
    const stored = Object.fromEntries(
      Object.entries(this.stored()).map(([m, enabled]) => [m, { enabled }]),
    );
    return moduleOn(stored, id);
  }
  set = vi.fn((id: ModuleId, enabled: boolean) =>
    this.stored.update((s) => ({ ...s, [id]: enabled })),
  );
}

/** A stand-in KeysService: no keys kept until set (#144). */
export class FakeKeys {
  readonly keys = signal<Record<string, { masked: string; broken: boolean }> | undefined>({});
  save = vi.fn(async (_provider: string, _key: string) => ({ masked: 'sk-ant-…0123' }));
  remove = vi.fn(async (_provider: string) => undefined);
}

/** A stand-in RunsService: starts nothing, watches nothing (#144 step 3). */
export class FakeRuns {
  start = vi.fn(async (_noteId: string) => ({ runId: 'r1' }));
  watch = vi.fn((_runId: string, _next: (run: unknown) => void) => () => undefined);
}

/** This device's notifications, as a habit's Nudge me sees them (step 4 of #324). */
export class FakePush {
  readonly state = signal<PushState>('on');
  readonly error = signal('');
  enable = vi.fn(async () => this.state.set('on'));
  disable = vi.fn(async () => this.state.set('off'));
  beforeSignOut = vi.fn(async () => undefined);
}

/** A stand-in for the settings-doc seam (theme, modules, reader settings). */
export class FakeSettingsApi implements SettingsApi {
  private next: (
    data: Record<string, unknown> | undefined,
    fromCache: boolean,
    local: boolean,
  ) => void = () => undefined;
  readonly stop = vi.fn();
  listen = vi.fn(
    (
      _db: unknown,
      _path: string,
      next: (data: Record<string, unknown> | undefined, fromCache: boolean, local: boolean) => void,
    ) => {
      this.next = next;
      return this.stop;
    },
  );
  set = vi.fn((_db: unknown, _path: string, _data: Record<string, unknown>, _merge?: boolean) =>
    Promise.resolve(),
  );
  now = () => 'SERVER_TIME';

  push(data: Record<string, unknown> | undefined, fromCache = false, local = false): void {
    this.next(data, fromCache, local);
  }
}
