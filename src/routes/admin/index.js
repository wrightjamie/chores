import { registerAdminChoresRoutes } from './chores.js';
import { registerAdminDashboardRoutes } from './dashboard.js';
import { registerAdminHistoryRoutes } from './history.js';
import { registerAdminHolidaysRoutes } from './holidays.js';
import { registerAdminMembersRoutes } from './members.js';
import { registerAdminOverridesRoutes } from './overrides.js';
import { registerAdminScheduleRoutes } from './schedule.js';
import { registerAdminSettingsRoutes } from './settings.js';
import { registerAdminTokensRoutes } from './tokens.js';
import { registerAdminTriggersRoutes } from './triggers.js';

export function registerAdminRoutes(app, deps) {
  registerAdminDashboardRoutes(app, deps);
  registerAdminScheduleRoutes(app, deps);
  registerAdminChoresRoutes(app, deps);
  registerAdminTriggersRoutes(app, deps);
  registerAdminHolidaysRoutes(app, deps);
  registerAdminMembersRoutes(app, deps);
  registerAdminOverridesRoutes(app, deps);
  registerAdminSettingsRoutes(app, deps);
  registerAdminTokensRoutes(app, deps);
  registerAdminHistoryRoutes(app, deps);
}
