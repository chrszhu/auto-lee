'use strict';

// Verifies the data -> LCU mapping end to end against the BUNDLED data directory
// (data/matchup-runes, data/build-orders). No backend or client needed; the
// importer still hits Data Dragon for perk-slot resolution.

const path = require('path');

process.env.LOL_COMPANION_DATA_DIR = path.resolve(__dirname, '../data');
process.env.LOL_COMPANION_API = ''; // offline: use bundled data only
const importer = require('../src/importer');

const CHAMPS = [
  ['Blitzcrank', 53],
  ['Jhin', 202],
  ['Lux', 99],
  ['Garen', 86],
  ['MonkeyKing', 62], // name-mapping edge case (Wukong)
];

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}

async function run() {
  let failures = 0;
  for (const [champ, id] of CHAMPS) {
    try {
      const { page, display, meta } = await importer.buildRunePage(champ, '');
      assert(page.selectedPerkIds.length === 9, `${champ} rune page should have 9 perks, got ${page.selectedPerkIds.length}`);
      const runes6 = page.selectedPerkIds.slice(0, 6);
      assert(new Set(runes6).size === 6, `${champ} 6 runes should be unique, got [${runes6.join(',')}]`);
      const shards = page.selectedPerkIds.slice(6);
      shards.forEach((s) => assert(s >= 5000 && s < 5900, `${champ} shard id out of range: ${s}`));
      assert(page.primaryStyleId && page.subStyleId, `${champ} must have both styles`);
      assert(page.primaryStyleId !== page.subStyleId, `${champ} primary/secondary styles must differ`);
      // No opponent -> overall build; title is just "[Zhu] <champ>" (no "vs").
      assert(meta.scope === 'overall', `${champ} should be overall when no opponent, got ${meta.scope}`);
      assert(meta.opponent === null, `${champ} overall should have null opponent`);
      assert(!/ vs /i.test(page.name), `${champ} page name should not contain "vs": ${page.name}`);
      assert(page.name === `[Zhu] ${champ}`, `${champ} page name should be "[Zhu] ${champ}", got ${page.name}`);

      const { selection, display: spells } = await importer.buildSummonerSpells(champ, '');
      assert(selection.spell1Id && selection.spell2Id, `${champ} must have two summoner spells`);
      assert(selection.spell1Id !== selection.spell2Id, `${champ} summoner spells must be distinct`);
      // Default: Flash (id 4) on the RIGHT (spell2). Toggle swaps it to the left.
      const hasFlash = selection.spell1Id === 4 || selection.spell2Id === 4;
      if (hasFlash) {
        assert(selection.spell2Id === 4, `${champ} default should put Flash on the right (spell2)`);
        const swapped = (await importer.buildSummonerSpells(champ, '', { flashOnRight: false })).selection;
        assert(swapped.spell1Id === 4, `${champ} with flashOnRight:false should put Flash on the left (spell1)`);
      }

      // Display objects now carry icon URLs for the UI.
      assert(display.keystone && display.keystone.name, `${champ} keystone display should have a name`);
      assert(display.keystone.icon && /^https?:\/\//.test(display.keystone.icon), `${champ} keystone should have an icon URL`);
      assert(spells.every((s) => s.name && s.icon), `${champ} spell display should have name+icon`);

      const { itemSet, display: idisp } = await importer.buildItemSet(champ, id, '');
      assert(itemSet.blocks.length > 0, `${champ} item set should have blocks`);
      assert(itemSet.blocks.some((b) => b.type.startsWith('Core')), `${champ} should have a core block`);
      itemSet.blocks.forEach((b) => b.items.forEach((it) => assert(/^\d+$/.test(it.id), `${champ} item id must be numeric: ${it.id}`)));
      assert(idisp.core.every((c) => c.name && c.icon), `${champ} core item display should have name+icon`);

      const nm = (x) => (x && x.name) || '?';
      console.log(`\n✓ ${champ}`);
      console.log(`   runes: ${nm(display.keystone)} | ${nm(display.primaryStyle)} + ${nm(display.secondaryStyle)}`);
      console.log(`   spells: ${spells.map((s) => s.name).join(', ')} (ids ${selection.spell1Id}/${selection.spell2Id})`);
      console.log(`   build : start=${idisp.starting.map(nm).join('/')} consider=${idisp.consider.map(nm).join('/')} core=${idisp.core.map(nm).join(' > ')}`);
      console.log(`   blocks: ${itemSet.blocks.map((b) => `${b.type}(${b.items.length})`).join(', ')}`);
    } catch (e) {
      failures++;
      console.error(`\n✗ ${champ}: ${e.message}`);
    }
  }

  // Matchup path: an explicit opponent uses that matchup's data.
  try {
    const { page, meta } = await importer.buildRunePage('Blitzcrank', 'Thresh');
    assert(meta.scope === 'matchup', `expected matchup scope, got ${meta.scope}`);
    assert(meta.opponent === 'Thresh', `expected opponent Thresh, got ${meta.opponent}`);
    assert(page.name === '[Zhu] Blitzcrank', `matchup page name should still omit opponent, got ${page.name}`);
    assert(page.selectedPerkIds.length === 9, 'matchup page should have 9 perks');
    console.log('\n✓ matchup path: Blitzcrank vs Thresh -> scope=matchup, title omits opponent');
  } catch (e) {
    failures++;
    console.error(`\n✗ matchup path: ${e.message}`);
  }

  // Role override: a specific position uses that role's data (offline per-role file).
  try {
    const { itemSet, display } = await importer.buildItemSet('Lux', 99, '', 'MIDDLE');
    assert(display.position === 'MIDDLE', `expected MIDDLE build, got ${display.position}`);
    assert(itemSet.blocks.some((b) => b.type.startsWith('Core')), 'role build should have a core block');
    const { page } = await importer.buildRunePage('Lux', '', 'MIDDLE');
    assert(page.selectedPerkIds.length === 9, 'role rune page should have 9 perks');
    console.log('\n✓ role override: Lux MIDDLE -> position-specific build + valid runes');
  } catch (e) {
    failures++;
    console.error(`\n✗ role override: ${e.message}`);
  }

  // Build paths: one item set per path; Tear only on paths that finish a Tear item.
  try {
    const TEAR_ITEMS = new Set(['3003', '3004', '3119', '3040', '3042', '3121']);
    const veigar = await importer.buildItemSet('Veigar', 45, '', 'MIDDLE');
    assert(veigar.display.paths.length === 1, `Veigar's thin Mid builds should be dropped, got ${veigar.display.paths.length}`);
    assert(veigar.itemSets.filter((s) => s.title.includes(' · Mid · ')).length === 1, 'no item sets for thin builds');
    const def = await importer.buildItemSet('Lux', 99, '', 'UTILITY');
    const paths = def.display.paths;
    assert(paths.length >= 2, `expected multiple Lux support paths, got ${paths.length}`);
    assert(paths.every((p) => !p.lowSample), 'only builds with a real sample are offered');
    const mid = def.itemSets.filter((s) => s.title.includes(' · Support · '));
    assert(mid.length === paths.length, 'one Support item set per Support build');
    assert(def.itemSets.slice(0, mid.length).every((s) => mid.includes(s)), 'detected role sets come first');
    const pcts = mid.map((s) => Number(/(\d+)% played/.exec(s.title)[1]));
    assert(pcts.every((v, i) => i === 0 || pcts[i - 1] >= v), `Support sets sorted by % played: ${pcts}`);
    assert(mid.every((s) => /% WR$/.test(s.title)), 'titles carry win rate');
    assert(new Set(def.itemSets.map((s) => s.uid)).size === def.itemSets.length, 'item set uids are unique');
    for (const itemSet of [...veigar.itemSets, ...def.itemSets]) {
      const name = itemSet.title;
      assert(!itemSet.blocks.some((b) => b.type.startsWith('Or for')), `${name}: no item-2 row`);
      const core = itemSet.blocks.find((b) => b.type.startsWith('Core'));
      assert(core, `${name} should have a Core block`);
      const consider = itemSet.blocks.find((b) => b.type === 'Consideration items (first back)');
      const tearBuild = core.items.some((it) => TEAR_ITEMS.has(it.id));
      assert(tearBuild === !!(consider && consider.items.some((it) => it.id === '3070')), `Tear in ${name} only when the build finishes a Tear item`);
      const start = itemSet.blocks.find((b) => b.type.startsWith('Starting'));
      assert(start.items.some((it) => ['3340', '3363', '3364'].includes(it.id)), `${name} starting row should include a trinket`);
      assert(!start.items.some((it) => ['3171', '3175', '3172', '3173', '3174', '3170', '3168'].includes(it.id)), `${name}: no quest boots`);
      const situational = itemSet.blocks.find((b) => b.type.startsWith('Situational'));
      assert(!situational || /^Situational \((\d+% \/ )*\d+%\)$/.test(situational.type), `${name} situational title lists pick %: ${situational && situational.type}`);
      const shown = new Set(itemSet.blocks.filter((b) => b !== situational).flatMap((b) => b.items.map((i) => i.id)));
      assert(!situational || situational.items.every((it) => !shown.has(it.id)), `${name} situational should not repeat items`);
      const pot = start && start.items.find((it) => it.id === '2003');
      assert(pot && pot.count >= 1, `${name} starting block should include Health Potion(s)`);
    }
    console.log(`\n✓ item sets: ${def.itemSets.map((s) => s.title).join(' | ')}`);
    for (const p of paths) {
      const { display } = await importer.buildItemSet('Lux', 99, '', 'UTILITY', p.id);
      assert(display.selectedPathId === p.id, `path ${p.id} should be selected`);
      const { page } = await importer.buildRunePage('Lux', '', 'UTILITY', p.id);
      const raw = (await require('../src/dataClient').getBuildOrder('Lux', '', 'UTILITY')).buildPaths.find((x) => x.id === p.id);
      if (raw.runes) {
        assert(JSON.stringify(page.selectedPerkIds) === JSON.stringify(raw.runes.perkIds), `${p.name} rune page should follow the path`);
      }
    }
    console.log(`\n✓ build paths: Lux UTILITY -> ${paths.map((p) => p.name).join(' | ')}`);
  } catch (e) {
    failures++;
    console.error(`\n✗ build paths: ${e.message}`);
  }

  console.log(`\n${failures ? '❌' : '✅'} ${CHAMPS.length - failures}/${CHAMPS.length} champions + matchup check mapped cleanly from bundled data`);
  process.exit(failures ? 1 : 0);
}

run();
