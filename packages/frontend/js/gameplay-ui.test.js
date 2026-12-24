'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
// Execute the production pre-action handler with a minimal UI state.
const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const handler = source.slice(source.indexOf('function executePreAction()'), source.indexOf('// ============================================================\n//  SEND ACTION'));
function run(selected, current, action = 'call') {
  const sent = [];
  const context = { preAction: action, preActionToCall: selected, myUserId: 'me',
    gameState: {yourTurn:true, currentBetToCall:current, players:[{userId:'me',currentBet:0}]},
    sendAction: action => sent.push(action) };
  vm.createContext(context);
  vm.runInContext(handler, context);
  const executed = vm.runInContext('executePreAction()', context);
  return { sent, executed };
}
test('a queued call never accepts a larger last-moment raise', () => {
  const result = run(100, 1000);
  assert.equal(result.executed, false);
  assert.deepEqual(result.sent, []);
});
test('an unchanged queued call executes once', () => {
  assert.deepEqual(run(100, 100).sent, ['call']);
});
test('a queued fold remains valid when the wager changes', () => {
  assert.deepEqual(run(100, 1000, 'fold').sent, ['fold']);
});

test('folding clears both hero cards and opponent backs even when cards remain in state', () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { dataset:{}, style:{}, innerHTML:'',
      setAttribute() {}, removeAttribute() {}, querySelector() { return null; },
      replaceChildren() { this.innerHTML = ''; } });
    return nodes.get(id);
  }
  const player = { userId:'me', username:'Alex', stack:1000, holeCards:['As','Ks'], folded:false };
  const context = { NUM_SEATS:1, gameState:{ players:[player], handId:'hand-1' },
    myUserId:'me', calculateVisualPosition:() => 3, $:node,
    renderCardHTML:(card, size) => `<div class="card ${size || ''}">${card || 'back'}</div>`,
    esc:String, truncName:String, fmt:String, myFollowSet:new Set(), BADGE_ICONS:{}, applyBadge() {} };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function updateNameplates()'), source.indexOf('// Dealer button')), context);
  const render = () => vm.runInContext('updateNameplates()', context);
  render();
  assert.match(node('playerCards-3').innerHTML, /As/);
  assert.match(node('playerCards-3').className, /hero/);
  player.folded = true;
  render();
  assert.equal(node('playerCards-3').innerHTML, '');
  player.userId = 'opponent';
  player.folded = false;
  player.holeCards = ['??','??'];
  render();
  assert.equal((node('playerCards-3').innerHTML.match(/back/g) || []).length, 2);
  assert.doesNotMatch(node('playerCards-3').className, /hero/);
  player.folded = true;
  render();
  assert.equal(node('playerCards-3').innerHTML, '');
});

test('only the dealer button renders and follows the rotated seat even after folding', () => {
  const container = { innerHTML:'' };
  const context = { $:() => container, gameState:{handId:'hand-1', players:Array.from({length:6},()=>({folded:true})), smallBlindSeat:1, bigBlindSeat:2}, calculateVisualPosition:seat => 7-seat };
  vm.createContext(context);
  const start = source.indexOf('function renderTableMarkers()');
  vm.runInContext(source.slice(start, source.indexOf('// ============================================================', start)), context);
  for(let seat=0;seat<6;seat++) {
    context.gameState.dealerSeat = seat;
    vm.runInContext('renderTableMarkers()', context);
    assert.match(container.innerHTML, new RegExp(`marker-pos-${6-seat}`));
    assert.equal((container.innerHTML.match(/class="table-marker /g)||[]).length, 1);
    assert.doesNotMatch(container.innerHTML, /Small blind|Big blind|>SB<|>BB</);
  }
  context.gameState.handId = null;
  vm.runInContext('renderTableMarkers()', context);
  assert.equal(container.innerHTML, '');
});


test('phone players can send fold, call, check, and raise through the authenticated socket', () => {
  const sent=[];
  const start=source.indexOf('function sendAction(');
  const context={isMobileDevice:true, socket:{emit:(event,payload)=>sent.push({event,payload})},
    clearTimer(){},crypto:{randomUUID:()=> 'action-id'},myTableId:'station100',gameState:{handCount:9}};
  vm.createContext(context);
  vm.runInContext(source.slice(start,source.indexOf('// ============================================================',start)),context);
  for (const action of ['fold','call','check','raise']) context.sendAction(action,action==='raise'?600:0);
  assert.deepEqual(sent.map(item=>item.payload.action),['fold','call','check','raise']);
  assert.ok(sent.every(item=>item.event==='action' && item.payload.handCount===9));
  assert.equal(sent[3].payload.amount,600);
});

test('phone observers get clickable open seats and seated players cannot switch seats', () => {
  const nodes=Array.from({length:6},()=>({innerHTML:''}));
  const start=source.indexOf('function renderSeats()');
  const context={isMobileDevice:true,NUM_SEATS:6,mySeat:null,
    gameState:{players:Array(6).fill(null)},calculateVisualPosition:seat=>seat,$:id=>nodes[Number(id.split('-')[1])-1]};
  vm.createContext(context);
  vm.runInContext(source.slice(start,source.indexOf('// ============================================================',start)),context);
  context.renderSeats();
  assert.ok(nodes.every((node,i)=>node.innerHTML.includes(`data-empty-seat="${i}"`)));
  context.mySeat=3;
  context.renderSeats();
  assert.ok(nodes.every(node=>node.innerHTML===''));
});

// ---- fold warning, hot keys, the between-hands notice ----
const section = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
test('a queued fold never throws away a free check', () => {
  const sent = [];
  const context = { preAction: 'fold', preActionToCall: null, myUserId: 'me',
    gameState: { yourTurn: true, currentBetToCall: 0, players: [{ userId: 'me', currentBet: 0 }] },
    sendAction: action => sent.push(action) };
  vm.createContext(context);
  vm.runInContext(handler, context);
  assert.equal(vm.runInContext('executePreAction()', context), false);
  assert.deepEqual(sent, []);
});
test('the Fold button asks first when checking is free, and folds at once when facing a bet', () => {
  const controls = section('function renderControls()', '// ============================================================\n//  FOLD WARNING');
  assert.match(controls, /const fold = \(\) => \{ if \(canCheck\) showFoldWarning\(bc, checkOrCall\); else sendAction\('fold'\); \};/);
  assert.match(controls, /\$\('foldBtn'\)\?\.addEventListener\('click', fold\)/);
  assert.doesNotMatch(controls, /addEventListener\('click', \(\) => sendAction\('fold'\)\)/);
});
test('hot keys map to the turn actions and stay quiet for held or modified keys', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(section('function hotKeyFor(', 'function applyHotKeys()'), context);
  const hit = (key, extra = {}, warning = false) => context.hotKeyFor({ key, ...extra }, warning);
  assert.deepEqual(['f', 'F', 'c', 'r', 'b', '1', '4', 'ArrowUp', 'ArrowDown'].map(key => hit(key)),
    ['fold', 'fold', 'checkOrCall', 'raise', 'raise', 'preset-0', 'preset-3', 'nudge-up', 'nudge-down']);
  assert.equal(hit('f', { repeat: true }), null);
  assert.equal(hit('c', { ctrlKey: true }), null);
  assert.equal(hit('r', { metaKey: true }), null);
  assert.equal(hit('x'), null);
  assert.equal(hit('Enter'), null);
  // With the warning up, only its own two answers and Escape do anything.
  assert.deepEqual(['c', 'f', 'Escape', 'r', '4'].map(key => hit(key, {}, true)), ['warning-check', 'warning-fold', 'warning-close', null, null]);
});
test('Enter in the amount box places the typed bet', () => {
  const controls = section('function renderControls()', '// ============================================================\n//  FOLD WARNING');
  assert.match(controls, /bi\?\.addEventListener\('keydown', event => \{\s*if \(event\.key !== 'Enter'[^]*?raise\(\);\s*\}\);/);
});
test('the "next hand starts shortly" notice waits out the normal pause between hands', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(section('const NEXT_HAND_GRACE_MS', 'function updateWaitingState()'), context);
  const due = (waiting, now) => vm.runInContext(`waitingNoticeDue(${waiting}, ${now})`, context);
  assert.equal(due(false, 0), true, 'a table that is really waiting says so at once');
  assert.equal(due(true, 1000), false, 'a hand just ended before the flop: say nothing');
  assert.equal(due(true, 4000), false);
  assert.equal(due(true, 7100), true, 'the deal is late: now say it');
  assert.equal(due(false, 7200), true);
  assert.equal(due(true, 7300), false, 'the pause is timed afresh after every hand');
});
test('topping up offers totals above the current stack, up to the table maximum', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(section('function topUpRange(', 'function showTopUpDialog()'), context);
  const range = (...args) => JSON.parse(JSON.stringify(context.topUpRange(...args)));
  assert.deepEqual(range(640000, 200000, 1000000, 1000), { min: 641000, max: 1000000 });
  assert.deepEqual(range(640500, 200000, 1000000, 1000), { min: 641000, max: 1000000 });
  assert.deepEqual(range(50000, 200000, 1000000, 1000), { min: 200000, max: 1000000 }, 'a short stack tops up to at least the minimum buy-in');
  assert.deepEqual(range(999500, 200000, 1000000, 1000), { min: 1000000, max: 1000000 });
  assert.equal(context.topUpRange(1000000, 200000, 1000000, 1000), null, 'nothing to add at the maximum');
  assert.equal(context.topUpRange(1200000, 200000, 1000000, 1000), null, 'or above it');
  assert.equal(context.topUpRange(0, 200000, 1000000, 1000), null, 'an empty stack buys back in instead');
});
test('a rebuy pause is announced once: to the busted player as theirs, to the others by name', () => {
  const context = { truncName: name => name };
  vm.createContext(context);
  vm.runInContext(section('function rebuyPauseNotice(', 'function noticeRebuyPause()'), context);
  const notice = (...args) => { const n = context.rebuyPauseNotice(...args); return n && JSON.parse(JSON.stringify(n)); };
  const players = [{ userId: 'me', username: 'Me', busted: true }, { userId: 'x', nostrName: 'Xan', stack: 9000 }, null];
  assert.equal(notice({ rebuyPauseUntil: null, players }, 'me', 0), null);
  assert.deepEqual(notice({ rebuyPauseUntil: 5000, players }, 'me', 0), { until: 5000, mine: true });
  assert.deepEqual(notice({ rebuyPauseUntil: 5000, players }, 'x', 0), { until: 5000, mine: false, names: 'Me' });
  assert.equal(notice({ rebuyPauseUntil: 5000, players }, 'x', 5000), null, 'not again for the same pause');
  assert.equal(notice({ rebuyPauseUntil: 5000, players: [players[1]] }, 'x', 0), null);
});
