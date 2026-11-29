'use strict';

// Maps your backend's build/rune data into the exact shapes the League client
// expects, and pushes them in via the LCU API.
//
//   Rune page : POST /lol-perks/v1/pages   (9 selectedPerkIds + 2 style ids)
//   Item set  : PUT  /lol-item-sets/v1/item-sets/{summonerId}/sets

const ddragon = require('./ddragon');
const dataClient = require('./dataClient');

const PAGE_PREFIX = '[Zhu]';

// Resolve the rune/spell source:
//   - a specific lane opponent -> that matchup's data (if we have it)
//   - otherwise -> the champion's OVERALL aggregate (the general build-order,
//     which carries the same rune/spell fields across all of its games).
// Returns { src, scope: 'matchup'|'overall', opponent }.
async function resolveRuneSource(champion, opponent, position) {
  if (opponent) {
    const matchup = await dataClient.getMatchupRunes(champion);
    const entry = matchup && matchup.opponents ? matchup.opponents[opponent] : null;
    if (entry && entry.runes) return { src: entry.runes, scope: 'matchup', opponent };
  }
  const build = await dataClient.getBuildOrder(champion, '', position);
  if (!build || build.available === false) throw new Error(`No data for ${champion}`);
  return { src: build, scope: 'overall', opponent: null };
}

function topId(group) {
  return group && group.items && group.items[0] ? group.items[0].runeId : null;
}

// Pick the secondary tree + two runes from it (two different rows).
//
// The secondary tree MUST differ from the primary (the client rejects same-tree
// secondaries). Aggregate "overall" data can report a secondary style equal to
// the primary, so we don't trust that field: we look at the actual secondary
// runes, drop any that belong to the primary tree, prefer the suggested style
// when it's valid, otherwise use the style of the most common remaining rune.
async function pickSecondary(secondaryRunes, primaryStyleId, preferredStyleId) {
  const items = (secondaryRunes && secondaryRunes.items) || [];
  const annotated = [];
  for (const it of items) {
    const info = await ddragon.perkSlot(it.runeId);
    if (info && info.styleId !== primaryStyleId) {
      annotated.push({ runeId: it.runeId, styleId: info.styleId, slot: info.slot });
    }
  }
  if (!annotated.length) return null;

  const styleId = preferredStyleId && preferredStyleId !== primaryStyleId && annotated.some((a) => a.styleId === preferredStyleId)
    ? preferredStyleId
    : annotated[0].styleId;

  const chosen = [];
  const usedSlots = new Set();
  for (const a of annotated) {
    if (a.styleId !== styleId || usedSlots.has(a.slot)) continue;
    usedSlots.add(a.slot);
    chosen.push(a.runeId);
    if (chosen.length === 2) break;
  }
  return { styleId, runes: chosen };
}

// Assemble a complete, client-valid rune page (overall, or matchup-specific).
// With build paths, the page follows the chosen path (or the most played one)
// unless a matchup page applies and the user hasn't picked a path.
async function buildRunePage(champion, opponent, position, pathId) {
  const { src: r, scope, opponent: oppName } = await resolveRuneSource(champion, opponent, position);

  if (scope === 'overall' || pathId) {
    const build = scope === 'overall' ? r : await dataClient.getBuildOrder(champion, '', position);
    const paths = build ? solidPaths(build) : [];
    const path = paths.find((p) => p.id === pathId) || paths[0];
    const pr = path && path.runes;
    if (pr && Array.isArray(pr.perkIds) && pr.perkIds.length === 9 && pr.primaryStyle.runeId !== pr.subStyle.runeId) {
      const lite = (x) => ({ name: x.name, icon: x.icon || null });
      return {
        page: {
          name: `${PAGE_PREFIX} ${champion}`.slice(0, 50),
          primaryStyleId: pr.primaryStyle.runeId,
          subStyleId: pr.subStyle.runeId,
          selectedPerkIds: pr.perkIds,
          current: true,
        },
        meta: {
          scope: scope === 'overall' ? 'overall' : 'path',
          opponent: null,
          pathLabel: path.core && path.core[0] ? `${path.core[0].name} build` : path.label,
          summonerSpells: (build.summonerSpells && build.summonerSpells.items) || [],
        },
        display: { keystone: lite(pr.keystone), primaryStyle: lite(pr.primaryStyle), secondaryStyle: lite(pr.subStyle) },
      };
    }
  }

  const keystone = topId(r.keystones);
  const primaryStyleId = topId(r.primaryStyles);

  const primaryRunes = (r.primaryRunes && r.primaryRunes.slots ? [...r.primaryRunes.slots] : [])
    .sort((a, b) => a.slot - b.slot)
    .map((s) => (s.items && s.items[0] ? s.items[0].runeId : null))
    .filter(Boolean);

  const sec = await pickSecondary(r.secondaryRunes, primaryStyleId, topId(r.secondaryStyles));
  const subStyleId = sec ? sec.styleId : null;
  const secondaryRunes = sec ? sec.runes : [];

  const shards = (r.statShards && r.statShards.slots ? [...r.statShards.slots] : [])
    .sort((a, b) => a.slot - b.slot)
    .map((s) => (s.items && s.items[0] ? s.items[0].runeId : null))
    .filter(Boolean);

  const selectedPerkIds = [keystone, ...primaryRunes, ...secondaryRunes, ...shards].filter(Boolean);

  if (!keystone || !primaryStyleId || !subStyleId || subStyleId === primaryStyleId || selectedPerkIds.length !== 9) {
    throw new Error(`Incomplete rune data for ${champion} (got ${selectedPerkIds.length}/9 perks)`);
  }

  const topOf = (group) => (group && group.items && group.items[0]
    ? { name: group.items[0].name, icon: group.items[0].icon || null }
    : null);
  // Reflect the actually-chosen secondary style (may differ from the raw top).
  const subItem = (r.secondaryStyles && r.secondaryStyles.items
    ? r.secondaryStyles.items.find((s) => s.runeId === subStyleId)
    : null);
  return {
    page: {
      name: `${PAGE_PREFIX} ${champion}`.slice(0, 50),
      primaryStyleId,
      subStyleId,
      selectedPerkIds,
      current: true,
    },
    meta: { scope, opponent: oppName, summonerSpells: (r.summonerSpells && r.summonerSpells.items) || [] },
    display: {
      keystone: topOf(r.keystones),
      primaryStyle: topOf(r.primaryStyles),
      secondaryStyle: subItem ? { name: subItem.name, icon: subItem.icon || null } : topOf(r.secondaryStyles),
    },
  };
}

async function applyRunePage(lcu, page) {
  // Clear out any page we previously created, then any deletable page if we're
  // at the inventory limit, so the POST always has room.
  const pages = (await lcu.get('/lol-perks/v1/pages')) || [];
  for (const p of pages) {
    if (typeof p.name === 'string' && p.name.startsWith(PAGE_PREFIX) && p.isDeletable) {
      await lcu.request('DELETE', `/lol-perks/v1/pages/${p.id}`);
    }
  }
  const inv = await lcu.get('/lol-perks/v1/inventory');
  if (inv && typeof inv.ownedPageCount === 'number') {
    let fresh = (await lcu.get('/lol-perks/v1/pages')) || [];
    while (fresh.filter((p) => p.isDeletable).length >= inv.ownedPageCount) {
      const victim = fresh.find((p) => p.isDeletable);
      if (!victim) break;
      await lcu.request('DELETE', `/lol-perks/v1/pages/${victim.id}`);
      fresh = (await lcu.get('/lol-perks/v1/pages')) || [];
    }
  }
  return (await lcu.request('POST', '/lol-perks/v1/pages', page)).body;
}

// ---- Summoner spells ----

const FLASH_ID = 4;

// Top two distinct summoner spells for the matchup, as client spell ids.
// Slot order: spell1Id = left (bound to D by default), spell2Id = right (F).
// By default we put Flash on the RIGHT (F); `flashOnRight: false` swaps it to the
// left. If neither spell is Flash, frequency order is kept and the toggle just
// swaps the two.
async function buildSummonerSpells(champion, opponent, opts = {}) {
  const flashOnRight = opts.flashOnRight !== false; // default true
  const { src } = await resolveRuneSource(champion, opponent, opts.position);
  const items = (src.summonerSpells && src.summonerSpells.items) || [];
  const seen = new Set();
  const top = items.filter((s) => s.spellId && !seen.has(s.spellId) && seen.add(s.spellId)).slice(0, 2);
  if (top.length !== 2) throw new Error(`Incomplete summoner-spell data for ${champion}`);

  let ordered = top;
  const flash = top.find((s) => s.spellId === FLASH_ID);
  const other = top.find((s) => s.spellId !== FLASH_ID);
  if (flash && other) ordered = flashOnRight ? [other, flash] : [flash, other];
  else if (!flashOnRight) ordered = [top[1], top[0]]; // no flash: toggle still swaps

  return {
    selection: { spell1Id: ordered[0].spellId, spell2Id: ordered[1].spellId },
    display: ordered.map((s) => ({ name: s.name, icon: s.icon || null })),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Set summoner spells (only valid during champ select). The client sometimes
// ignores or resets a spell change (notably right around lock-in), which makes
// auto-set look flaky — so we PATCH, then read the session back and retry until
// the slots actually match (or we run out of attempts).
async function applySummonerSpells(lcu, selection) {
  const patch = () => lcu.request('PATCH', '/lol-champ-select/v1/session/my-selection', selection);
  await patch();
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(250);
    let me = null;
    try {
      const session = await lcu.get('/lol-champ-select/v1/session');
      me = session && (session.myTeam || []).find((c) => c.cellId === session.localPlayerCellId);
    } catch {
      /* session read failed — try again */
    }
    if (me && me.spell1Id === selection.spell1Id && me.spell2Id === selection.spell2Id) {
      return true; // confirmed applied
    }
    await patch();
  }
  return false;
}

// ---- Item set ----

const UID_PREFIX = 'zhulol-';
const TEAR_ID = 3070;
const ROLE_LABEL = { TOP: 'Top', JUNGLE: 'Jungle', MIDDLE: 'Mid', BOTTOM: 'Bot', UTILITY: 'Support' };

// Builds with too few games aren't worth offering; keep the most played one regardless.
function solidPaths(build) {
  const ps = Array.isArray(build.buildPaths) ? build.buildPaths : [];
  const keep = ps.filter((p) => !p.lowSample);
  return keep.length ? keep : ps.slice(0, 1);
}

async function buildItemSet(champion, championId, opponent, position, pathId) {
  const build = await dataClient.getBuildOrder(champion, opponent, position);
  if (!build || build.available === false) throw new Error(`No build data for ${champion}`);

  const paths = solidPaths(build);
  const chosen = paths.find((p) => p.id === pathId) || paths[0] || null;
  const { tearFamily } = await ddragon.items();

  const dedupe = (list) => {
    const seen = new Set();
    return list.filter((it) => it && !seen.has(it.itemId) && seen.add(it.itemId));
  };
  const top = (list, n, minPct = 0) => (list || []).filter((it) => (it.pct ?? 100) >= minPct).slice(0, n);
  const byPct = (list) => list.slice().sort((a, b) => (b.pct || 0) - (a.pct || 0));
  const ids = (list) => list.map((it) => ({ id: String(it.itemId), count: it.count || 1 }));
  const pathName = (p) => `${p.core[0] ? p.core[0].name : p.label} build`;

  const page = (p, b) => {
    const core = p
      ? p.core
      : dedupe((b.slots || []).slice().sort((x, y) => x.slot - y.slot).map((s) => (s.items && s.items[0]) || null));
    // Tear is only worth it when the build finishes a Tear item — then it's a must-buy.
    const tearBuild = core.some((it) => tearFamily.has(String(it.itemId)));
    const early = (p ? p.early || [] : (b.earlyItems || {}).items || []).filter((e) =>
      e.itemId === TEAR_ID ? tearBuild : e.pct >= 15
    );
    if (tearBuild && !early.some((e) => e.itemId === TEAR_ID)) {
      const tear = ((b.earlyItems || {}).items || []).find((e) => e.itemId === TEAR_ID);
      early.unshift(tear || { itemId: TEAR_ID, name: 'Tear of the Goddess' });
    }
    // Tier-2 boots only: the tier-3 upgrade isn't buyable, it completes on its own.
    const boots = top(p && p.boots && p.boots.length ? p.boots : (b.boots || {}).items, 1);
    const trinkets = top((b.trinket || {}).items, 2, 20);
    const consider = dedupe([...early, ...top((b.supportItem || {}).items, 1)]);
    const opening = p && p.startingSet && p.startingSet.items.length
      ? p.startingSet.items
      : p && p.starting && p.starting.length ? p.starting : top((b.starting || {}).items, 3);
    const startRow = [...opening.slice(0, 4), ...dedupe([...boots, ...trinkets])];
    // Each core item preceded by its components in the order players usually finish them.
    const comps = new Map(((p && p.components) || []).map((c) => [c.itemId, c.order]));
    const coreRow = core.flatMap((c) => [...(comps.get(c.itemId) || []), { ...c, major: true }]);
    const shown = new Set([...core, ...consider, ...boots, ...trinkets].map((it) => it.itemId));
    // What players on this build actually add, most picked first; older data lacks
    // `situational`, so fall back to the build's item-2 options + late items.
    const own = p ? byPct(p.situational || [...(p.tree || []).slice(1), ...(p.late || [])]) : [];
    let situational = dedupe(own).filter((it) => !shown.has(it.itemId));
    if (situational.length < 4) {
      // Thin sample: top up with the role's most picked items.
      const roleItems = byPct((b.slots || []).flatMap((s) => s.items || []));
      situational = dedupe([...situational, ...roleItems]).filter((it) => !shown.has(it.itemId)).slice(0, Math.max(4, situational.length));
    }
    const role = ROLE_LABEL[b.position] || null;
    const title = p
      ? [pathName(p).replace(/ build$/, ''), role, `${Math.round(p.pct)}% played`, p.winRate != null ? `${Math.round(p.winRate)}% WR` : null]
      : [`${champion}`, role];
    const sitPcts = situational.map((it) => `${Math.round(it.pct || 0)}%`).join(' / ');
    const blocks = [
      { type: 'Starting + boots + trinket', items: ids(startRow) },
      { type: 'Consideration items (first back)', items: ids(consider) },
      { type: comps.size ? 'Core (components in buy order)' : 'Core', items: ids(coreRow) },
      { type: `Situational (${sitPcts})`, items: ids(situational) },
    ].filter((x) => x.items.length);
    return {
      itemSet: {
        uid: `${UID_PREFIX}${championId}-${b.position || 'any'}-${p ? p.id : 'main'}`,
        associatedChampions: [Number(championId)],
        associatedMaps: [11, 12],
        title: title.filter(Boolean).join(' · '),
        type: 'custom',
        map: 'any',
        mode: 'any',
        startedFrom: 'blank',
        preferredItemSlots: [],
        blocks,
      },
      opening: startRow,
      consider,
      core: coreRow,
      situational,
    };
  };
  const pagesFor = (b) => {
    const ps = solidPaths(b);
    return ps.length ? byPct(ps).map((p) => page(p, b)) : [page(null, b)];
  };

  // Item sets for the shop's set picker: this role's builds by % played, then
  // builds for the champion's other common roles (in case the role is off).
  const roles = (build.availablePositions || []).filter((r) => r.position && r.position !== build.position);
  const roleTotal = (build.availablePositions || []).reduce((s, r) => s + (r.games || 0), 0);
  const otherBuilds = [];
  for (const r of roles.filter((x) => roleTotal && x.games / roleTotal >= 0.1).slice(0, 2)) {
    try {
      const ob = await dataClient.getBuildOrder(champion, '', r.position);
      if (ob && ob.available !== false && ob.position === r.position) otherBuilds.push(ob);
    } catch {
      /* skip roles we can't load */
    }
  }
  const itemSets = [build, ...otherBuilds].flatMap(pagesFor).map((pg, i) => ({ ...pg.itemSet, sortrank: i }));
  const main = page(chosen, build);

  const lite = (list) => (list || []).map((it) => ({
    name: it.count > 1 ? `${it.name} ×${it.count}` : it.name,
    icon: it.icon || null,
    major: !!it.major,
  }));
  const withPct = (group, limit) => ((group && group.items) || []).slice(0, limit)
    .map((it) => ({ name: it.name, icon: it.icon || null, pct: it.pct, winRate: it.winRate ?? null }));
  const slotStats = [
    { label: 'Starting', items: withPct(build.starting, 4) },
    { label: 'Early', items: withPct(build.earlyItems, 3) },
    ...(build.slots || []).slice().sort((a, b) => a.slot - b.slot)
      .map((s) => ({ label: `Item ${s.slot}`, items: withPct(s, 4) })),
    { label: 'Boots', items: withPct(build.boots, 3) },
  ].filter((s) => s.items.length);
  return {
    itemSet: itemSets[0],
    itemSets,
    display: {
      starting: lite(main.opening),
      consider: lite(main.consider),
      core: lite(main.core),
      situational: main.situational.map((it) => ({ name: `${it.name} ${Math.round(it.pct || 0)}%`, icon: it.icon || null })),
      position: build.position || null,
      selectedPathId: chosen ? chosen.id : null,
      paths: paths.map((p) => ({
        id: p.id,
        name: pathName(p),
        pct: p.pct,
        winRate: p.winRate,
        lowSample: !!p.lowSample,
        badge: p.badge || null,
        icon: p.core[0] ? p.core[0].icon || null : null,
        core: lite(p.core),
      })),
      slotStats,
    },
  };
}

// sets: one item set or a list (all for the same champion). Replaces only sets
// we made for that champion; the user's own sets are kept.
async function applyItemSet(lcu, summonerId, sets) {
  const list = Array.isArray(sets) ? sets : [sets];
  const champs = new Set(list.flatMap((s) => s.associatedChampions || []));
  const titles = new Set(list.map((s) => s.title));
  const ours = (s) =>
    (s.associatedChampions || []).some((c) => champs.has(c)) &&
    ((typeof s.uid === 'string' && s.uid.startsWith(UID_PREFIX)) ||
      titles.has(s.title) ||
      (typeof s.title === 'string' && s.title.startsWith(PAGE_PREFIX)));
  const current = (await lcu.get(`/lol-item-sets/v1/item-sets/${summonerId}/sets`)) || {};
  const existing = Array.isArray(current.itemSets) ? current.itemSets : [];
  const body = {
    accountId: current.accountId || summonerId,
    itemSets: [...list, ...existing.filter((s) => !ours(s))],
    timestamp: Date.now(),
  };
  return (await lcu.request('PUT', `/lol-item-sets/v1/item-sets/${summonerId}/sets`, body)).body;
}

module.exports = {
  buildRunePage,
  applyRunePage,
  buildSummonerSpells,
  applySummonerSpells,
  buildItemSet,
  applyItemSet,
  PAGE_PREFIX,
};
