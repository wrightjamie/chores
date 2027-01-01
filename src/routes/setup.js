import { completeInitialSetup, hasAnyMembers } from '../services/setup.js';

const DEFAULT_EXTRA_ROWS = [
  {
    enabled: true,
    username: 'mum',
    display_name: 'Mum',
    role: 'parent',
    ha_key: '',
    emoji: '👩',
    colour: '#7c3aed',
  },
  {
    enabled: true,
    username: 'son',
    display_name: 'Son',
    role: 'child',
    ha_key: 'son',
    emoji: '👦',
    colour: '#0284c7',
  },
  {
    enabled: true,
    username: 'daughter',
    display_name: 'Daughter',
    role: 'child',
    ha_key: 'daughter',
    emoji: '👧',
    colour: '#db2777',
  },
];

function toArray(val) {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function parseSetupForm(body = {}) {
  const primaryParent = {
    username: String(body.parent_username || 'dad').trim(),
    display_name: String(body.parent_display_name || 'Dad').trim(),
    password: String(body.parent_password || ''),
    avatar_emoji: String(body.parent_emoji || '👨').trim() || '👨',
    colour: String(body.parent_colour || '#4f46e5').trim() || '#4f46e5',
  };

  const enabledSet = new Set(toArray(body.extra_enabled).map(String));
  const usernames = toArray(body.extra_username);
  const displayNames = toArray(body.extra_display_name);
  const roles = toArray(body.extra_role);
  const passwords = toArray(body.extra_password);
  const haKeys = toArray(body.extra_ha_key);
  const emojis = toArray(body.extra_emoji);
  const colours = toArray(body.extra_colour);

  const formRows = [];
  const extraMembers = [];

  for (let i = 0; i < usernames.length; i += 1) {
    const enabled = enabledSet.has(String(i));
    const row = {
      enabled,
      username: String(usernames[i] || '').trim(),
      display_name: String(displayNames[i] || '').trim(),
      role: roles[i] === 'parent' ? 'parent' : 'child',
      ha_key: String(haKeys[i] || '').trim(),
      emoji: String(emojis[i] || '🙂').trim() || '🙂',
      colour: String(colours[i] || '#3b82f6').trim() || '#3b82f6',
    };
    if (row.username || row.display_name || enabled) {
      formRows.push(row);
    }
    if (enabled) {
      extraMembers.push({
        ...row,
        avatar_emoji: row.emoji,
        password: String(passwords[i] || ''),
      });
    }
  }

  const starterSets = {
    includeDaily: Boolean(body.seed_daily),
    includeHouseholdBins: Boolean(body.seed_household_bins),
    includeBedroomBins: Boolean(body.seed_bedroom_bins),
    includeDinnerTrigger: Boolean(body.seed_dinner_trigger),
    includeBonusChores: Boolean(body.seed_bonus_chores),
  };

  return { primaryParent, extraMembers, formRows, starterSets };
}

export function registerSetupRoutes(app, { db, clock, config, scheduler }) {
  app.get('/setup', async (request, reply) => {
    if (hasAnyMembers(db)) {
      return reply.redirect(request.member?.role === 'parent' ? '/admin' : '/login');
    }
    return reply.view('setup.eta', {
      title: 'First-Time Setup',
      primaryParent: {
        username: 'dad',
        display_name: 'Dad',
        avatar_emoji: '👨',
        colour: '#4f46e5',
      },
      extraRows: DEFAULT_EXTRA_ROWS,
      starterSets: {
        includeDaily: true,
        includeHouseholdBins: true,
        includeBedroomBins: true,
        includeDinnerTrigger: true,
        includeBonusChores: true,
      },
      errorMsg: null,
    });
  });

  app.post('/setup', { preValidation: app.csrfProtection }, async (request, reply) => {
    if (hasAnyMembers(db)) {
      return reply.code(403).view('error.eta', {
        title: 'Setup Already Completed',
        message: 'Initial setup has already been completed. Please sign in.',
        statusCode: 403,
      });
    }

    const { primaryParent, extraMembers, formRows, starterSets } = parseSetupForm(
      request.body || {}
    );
    const result = await completeInitialSetup(db, clock, {
      primaryParent,
      extraMembers,
      starterSets,
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    });

    if (!result.ok) {
      return reply.code(result.statusCode || 400).view('setup.eta', {
        title: 'First-Time Setup',
        primaryParent,
        extraRows: formRows.length > 0 ? formRows : DEFAULT_EXTRA_ROWS,
        starterSets,
        errorMsg: result.error,
      });
    }

    reply.setCookie(config.SESSION_COOKIE_NAME, result.rawToken, {
      path: '/',
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
      maxAge: result.ttlSeconds,
    });

    if (scheduler) {
      await scheduler.tick();
    }

    return reply.redirect('/admin');
  });
}
