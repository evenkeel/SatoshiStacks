/* Pure wallet views shared by the app and isolated UI tests. No wallet calls. */
(function(root) {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const amounts = typeof module === 'object' && module.exports ? require('./amounts') : root.StacksAmounts;
  // The original bitcoin wallet view always speaks in sats, whatever table is open.
  const fmt = value => amounts.format(value, 'sats');
  const gr = value => amounts.format(value, 'grains');
  const labels = { reserved:'Preparing payment', in_flight:'Payment pending', succeeded:'Paid', failed:'Restoring balance', refunded:'Returned to your balance' };
  const transferNames = {identifier_purchase:'Username purchase',deposit:'Deposit',table_buyin:'Table buy-in',table_cashout:'Returned from table',withdrawal_reserved:'Withdrawal',withdrawal_refunded:'Withdrawal returned',recovered_credit:'Recovered balance'};
  const prefix = network => ({mainnet:'xsl1', testnet:'txsl1', devnet:'dxsl1'})[network] || 'xsl1';
  const shortId = id => `${String(id).slice(0,8)}…${String(id).slice(-6)}`;

  // Which account this is, in the terms a player recognises: their Nostr name,
  // their name@site identifier if they have one, and their npub. Shown on every
  // screen where money moves in or out.
  function identityHTML(account, userId) {
    const npub = typeof account?.npub === 'string' && /^npub1[0-9a-z]{20,}$/.test(account.npub) ? account.npub : '';
    const key = account?.pubkey || userId || '';
    if (!npub && !key) return '';
    const short = npub ? `${npub.slice(0, 13)}…${npub.slice(-8)}` : `${String(key).slice(0, 8)}…${String(key).slice(-8)}`;
    // The player's own Nostr picture; the house avatar for their key stands in
    // when there is none (and when the picture fails to load: see app.js).
    const picture = typeof account?.picture === 'string' && /^https:\/\//i.test(account.picture) ? account.picture : '';
    const house = typeof window === 'object' && window.StacksAvatars ? window.StacksAvatars.render(key) : '';
    const avatar = `<span class="wallet-identity-avatar" data-avatar-seed="${esc(key)}">${picture
      ? `<img class="avatar-photo" src="${esc(picture)}" alt="" referrerpolicy="no-referrer">` : house}</span>`;
    return `<div class="wallet-identity" role="group" aria-label="The account you are signed in as">
      ${avatar}
      <div class="wallet-identity-text">
        <span class="wallet-identity-label">Signed in as</span>
        ${account?.name ? `<strong class="wallet-identity-name">${esc(account.name)}</strong>` : ''}
        ${account?.nip05 ? `<span class="wallet-identity-nip05">${esc(account.nip05)}</span>` : ''}
        <span class="wallet-identity-npub" title="${esc(npub || key)}">${esc(short)}</span>
      </div>
    </div>`;
  }
  // What a Scruple deposit screen shows: the player's own address and anything on its way.
  function incomingHTML(scruple) {
    const incoming = scruple?.incoming || [];
    if (!incoming.length) return '';
    return `<h2 class="wallet-history-title">Deposits on their way</h2><ul class="wallet-history">${incoming.map(row =>
      `<li><span>${gr(row.amountGrains)}</span><span>${row.instant ? 'arriving, a few seconds' : `${Math.min(Number(row.confirmations) || 0, Number(row.required) || 0)} of ${Number(row.required) || 0} confirmations`}</span></li>`).join('')}</ul>`;
  }
  // ---- Ecash (only on a site that offers it: state.ecash is absent otherwise) ----
  // "On-chain | Ecash" above a deposit or withdrawal form. Not drawn when ecash
  // is the only way in and out.
  function tabsHTML(kind, active, onchain) {
    if (!onchain) return '';
    const tab = (name, label) => `<button type="button" class="wallet-tab${active === name ? ' is-active' : ''}" role="tab" aria-selected="${active === name}" data-action="${kind}-tab-${name}">${label}</button>`;
    return `<div class="wallet-tabs" role="tablist" aria-label="${kind === 'deposit' ? 'How to deposit' : 'How to withdraw'}">${tab('onchain', 'On-chain')}${tab('ecash', 'Ecash')}</div>`;
  }
  const testnetNote = network => (network && network !== 'mainnet' ? ` This is the ${esc(network)} site: ${esc(network)} ecash only, with no real value.` : '');
  // Deposit: paste or scan a note, see its amount, press Deposit.
  function ecashDepositHTML(state, neededGrains) {
    const e = state.ecash || {}, s = state.scruple || {};
    let body = `<div class="wallet-ecash">${tabsHTML('deposit', 'ecash', s.onchain !== false)}`;
    body += identityHTML(state.account || s.account, state.userId);
    if (neededGrains > 0) body += `<p class="wallet-status" role="status">You need ${gr(neededGrains)} more for that buy-in.</p>`;
    if (!e.depositsEnabled) return `${body}<p class="wallet-status" role="status">Ecash deposits are paused right now. Your balance stays recorded.</p><button class="login-back-btn" data-action="refresh-cashout">Back to account</button></div>`;
    body += `<p class="wallet-status">Paste a Scruple ecash note from your wallet, or scan its QR code. The whole amount is added to your account in a few seconds. There is no fee and nothing to wait for.</p>`
      + `<label for="ecashNote">Ecash note</label><textarea id="ecashNote" class="wallet-invoice-input" rows="4" placeholder="scashA…" autocomplete="off" spellcheck="false" autocapitalize="off" maxlength="8192"></textarea>`
      + `<div class="wallet-row"><button type="button" class="wallet-btn secondary" data-action="paste-ecash-note">Paste</button><button type="button" class="wallet-btn secondary" id="ecashScanBtn" data-action="scan-ecash-note" hidden>Scan QR code</button></div>`
      + `<div class="wallet-scanner" id="ecashScanner" hidden><video id="ecashScanVideo" playsinline muted></video><button type="button" class="login-back-btn" data-action="stop-ecash-scan">Stop scanning</button></div>`
      + `<p class="wallet-status wallet-note-amount" id="ecashNoteStatus" role="status" aria-live="polite">The amount shows here once you paste a note.</p>`
      + `<button type="button" class="wallet-btn" id="ecashDepositBtn" data-action="confirm-ecash-deposit" disabled>Deposit</button>`
      + `<p class="wallet-status">Smallest deposit: ${gr(e.minDepositGrains || 0)}. 1 XSL is ${gr(100000000)}.${testnetNote(s.network)}</p>`
      + `<p class="wallet-status wallet-custody">A note can be used once. Once it is deposited here, the copy in your wallet is spent.</p>`;
    return `${body}<button class="login-back-btn" data-action="refresh-cashout">Back to account</button></div>`;
  }
  // Where a player with a question about their money can reach a person.
  const HELP_LINE = '<p class="wallet-status wallet-help">Questions about your account? Email <a href="mailto:support@satoshistacks.com">support@satoshistacks.com</a> or message <a href="https://njump.me/npub1w5mza8rfd2wfpu2pjlfcucf6kck4z6n0eduj7mk4mqe47jfvjnlszjt3tg" target="_blank" rel="noopener noreferrer">Hootie on Nostr</a>.</p>';

  // Withdraw: an amount in, a note out.
  // The mint keeps a small fee from the wallet that imports a note. The house puts
  // that fee inside the note, so the player's wallet receives the full amount.
  const mintFee = e => Number(e?.swapFeeGrains) > 0 ? Number(e.swapFeeGrains) : 0;
  // How a withdrawal works, in the owner's words. The fee is the mint's own,
  // charged to the wallet that imports the note.
  function noteHowTo(e) {
    const fee = e?.coversCollectFee ? 'No fee' : `${gr(mintFee(e) || 1)} processing fee`;
    return `Copy+paste or scan the &quot;note&quot; (long string of text) and paste it in the account/wallet you want to deposit it. ${fee} - takes 2-3 seconds.`;
  }
  // Cancelling takes the note back at the mint: it stops working for whoever
  // holds it. The mint charges once to make a note and once to take it back.
  function cancelLine(e) {
    const fees = mintFee(e) ? `${gr(2 * mintFee(e))} in mint fees` : 'the mint\'s fees';
    return `Until a wallet collects a note, you can cancel it: the note stops working for anyone who has it, and the amount returns to your balance less ${fees}.`;
  }
  function ecashWithdrawHTML(state) {
    const e = state.ecash || {};
    const available = Number(state.availableSats) || 0, min = Number(e.minWithdrawalGrains) || 0;
    // What the site can pay as ecash right now may be less than the balance.
    const payable = Number.isSafeInteger(e.payableGrains) ? e.payableGrains : available;
    const max = Math.min(available, Number(e.maxWithdrawalGrains) || available, payable);
    if (!e.withdrawalsEnabled) return `<button class="wallet-btn secondary" disabled>Withdraw as ecash</button>${state.lightningStatus !== 'ready' ? '' : '<p class="wallet-status" role="status">Ecash withdrawals are paused right now. Your balance stays recorded.</p>'}`;
    if (available <= 0) return '<p class="wallet-status">No funds are available to withdraw.</p>';
    if (available < min) return `<p class="wallet-status">The smallest ecash withdrawal is ${gr(min)}.</p>`;
    if (payable < min) return '<p class="wallet-status" role="status">The site cannot pay ecash withdrawals right now. Your balance stays recorded; please try again later.</p>';
    return `<p class="wallet-status wallet-howto">${noteHowTo(e)}</p>
        <label for="ecashWithdrawalAmount">Amount in grains</label><input id="ecashWithdrawalAmount" class="wallet-invoice-input wallet-grains-input" type="number" min="${min}" max="${max}" step="1" value="${max}">
        <p class="wallet-status wallet-fine">Smallest withdrawal: ${gr(min)}.${payable < available ? ` The site can pay up to ${gr(payable)} as ecash right now.` : ''} ${cancelLine(e)}</p>
        <button class="wallet-btn" data-action="confirm-ecash-cashout">Withdraw as ecash</button>`;
  }
  // The player's withdrawal notes: the uncollected ones can be opened again.
  const noteLabels = { waiting: 'Waiting: the site is short of ecash right now', preparing: 'Being prepared', ready: 'Ready to collect', collected: 'Collected', failed: 'Returned to your balance', cancelling: 'Being cancelled', cancelled: 'Cancelled: returned to your balance' };
  // A note that still holds the player's money (or soon will, or is on its way back).
  const noteOpen = n => ['ready', 'preparing', 'waiting', 'cancelling'].includes(n.status);
  const cancelBtn = n => `<button type="button" class="wallet-btn secondary wallet-btn-small" data-action="cancel-ecash-note" data-request="${esc(n.requestId)}" title="The note stops working and the amount returns to your balance">Cancel</button>`;
  function noteRows(notes) {
    return notes.map(n =>
      `<li><span>${gr(n.amountGrains)}<br><small>${esc(noteLabels[n.status] || 'Checking status')}</small></span><span>${n.status === 'ready' && n.note
        ? `<button type="button" class="wallet-btn secondary wallet-btn-small" data-action="show-ecash-note" data-request="${esc(n.requestId)}">Show note</button> ${cancelBtn(n)}`
        : n.status === 'waiting' ? cancelBtn(n) : ''}</span></li>`).join('');
  }
  function ecashNotesHTML(ecash, filter = () => true, title = 'Ecash withdrawals') {
    const notes = (ecash?.notes || []).filter(filter);
    if (!notes.length) return '';
    return `<h2 class="wallet-history-title">${title}</h2><ul class="wallet-history wallet-ecash-notes">${noteRows(notes)}</ul>`;
  }
  // One withdrawal note, to copy or scan into a wallet.
  // What the waiting screen says while an ecash payment is in line on the server:
  // how many are in front, or the usual "working" line once its turn has come.
  function ecashQueueText(ahead, working) {
    const n = Number(ahead);
    if (!Number.isSafeInteger(n) || n <= 0) return working;
    return `You are in line: ${n === 1 ? '1 payment is' : `${n} payments are`} ahead of yours. Each takes a few seconds; yours starts as soon as ${n === 1 ? 'it is' : 'they are'} done.`;
  }
  function ecashNoteHTML(note, network, ecash) {
    const covered = Number(note.collectFeeGrains) > 0;
    return `<div class="wallet-wide wallet-wide-deposit wallet-wide-note"><section class="wallet-col"><p class="wallet-amount">Your ecash note<br><b class="wallet-balance">${gr(note.amountGrains)}</b></p>`
      + `<p class="wallet-status wallet-howto">${noteHowTo(covered ? { coversCollectFee: true } : ecash)}${covered ? ` The note holds ${gr(Number(note.collectFeeGrains))} extra to pay the mint's import fee, so your wallet receives the full ${gr(note.amountGrains)}.` : ''}${testnetNote(network)}</p></section>`
      + `<section class="wallet-col wallet-col-qr"><div class="wallet-qr" id="ecashNoteQR"></div>`
      + `<p class="wallet-address wallet-note-text" id="ecashNoteText">${esc(note.note)}</p>`
      + `<button class="wallet-btn" data-action="copy-ecash-note">Copy note</button></section>`
      + `<section class="wallet-col wallet-col-notes"><p class="wallet-status">This note is money: whoever imports it first has it. Do not share it.</p>`
      + `<p class="wallet-status wallet-custody">${cancelLine(ecash)}</p>`
      + `<button class="wallet-btn secondary" data-action="cancel-ecash-note" data-request="${esc(note.requestId)}">Cancel withdrawal</button>`
      + `<button class="login-back-btn" data-action="refresh-cashout">Back to account</button></section></div>`;
  }

  function depositHTML(scruple, neededGrains, ecash) {
    const confirmations = Number(scruple.depositConfirmations) || 2;
    let body = `${ecash ? tabsHTML('deposit', 'onchain', true) : ''}<div class="wallet-wide wallet-wide-deposit"><section class="wallet-col">`;
    body += identityHTML(scruple.account);
    if (neededGrains > 0) body += `<p class="wallet-status" role="status">You need ${gr(neededGrains)} more for that buy-in.</p>`;
    body += `<p class="wallet-status">Send Scruple (XSL) to the address on this screen. It belongs to this account alone: whatever arrives there is credited to the account shown above. It is yours for good; you can use it again.</p></section>`
      + `<section class="wallet-col wallet-col-qr"><div class="wallet-qr" id="scrupleDepositQR"></div>`
      + `<p class="wallet-address" id="scrupleDepositAddress">${esc(scruple.depositAddress)}</p>`
      + `<button class="wallet-btn" data-action="copy-scruple-address">Copy address</button></section>`
      + `<section class="wallet-col wallet-col-notes"><p class="wallet-status">${scruple.instantDepositsAll
          ? `Your deposit is credited within seconds of being sent, and you can play right away. Withdrawing it becomes possible once it has ${confirmations} confirmation${confirmations === 1 ? '' : 's'}, about ${confirmations * 5} minutes.`
          : Number(scruple.instantDepositMaxGrains) > 0
          ? `Deposits up to ${gr(scruple.instantDepositMaxGrains)} are credited within seconds. Larger ones are credited after ${confirmations} confirmation${confirmations === 1 ? '' : 's'}, about ${confirmations * 5} minutes.`
          : `Your account is credited after ${confirmations} confirmation${confirmations === 1 ? '' : 's'}, about ${confirmations * 5} minutes.`} Smallest deposit: ${gr(scruple.minDepositGrains || 5000)}. 1 XSL is ${gr(100000000)}.</p>`
      + `<p class="wallet-status wallet-custody">Send only Scruple on the ${esc(scruple.network || 'mainnet')} network. Anything else sent to this address is lost.</p>`
      + `<div id="scrupleIncoming">${incomingHTML(scruple)}</div>`;
    return body + '<button class="login-back-btn" data-action="refresh-cashout">Back to account</button></section></div>';
  }

  const DISCLAIMER = '<p class="wallet-status wallet-disclaimer" role="note">Satoshi Stacks is completely vibe coded. There are likely bugs. Do not deposit Scruple that you can\'t afford to lose. Do not buy Scruple. Mine it.</p>';
  // A section that stays folded until asked for. The id lets a redraw keep it open.
  const fold = (id, label, inner, open) => inner ? `<details class="wallet-fold" id="${id}"${open ? ' open' : ''}><summary>${label}</summary>${inner}</details>` : '';

  // The account view when the site's money is Scruple (grains): the balance, a
  // way in and a way out. Everything else is folded away or left out until it matters.
  function scrupleHTML(state, options = {}) {
    const s = state.scruple || {};
    // Ecash, where the site offers it. `chain` is false when ecash is the only rail.
    const e = state.ecash || null;
    const chain = !e || s.onchain !== false;
    const ecashOut = e ? (e.notes || []).filter(n => n.status === 'ready' || n.status === 'preparing' || n.status === 'waiting').reduce((sum, n) => sum + (Number(n.amountGrains) || 0), 0) : 0;
    const history = (state.payments || []).slice(0,5);
    const pending = (state.payments || []).filter(p => ['reserved','in_flight','failed'].includes(p.status));
    const reserved = state.pendingWithdrawalSats ?? pending.reduce((sum,p)=>sum+p.amount_sats,0);
    const available = Number(state.availableSats) || 0;
    const live = state.lightningStatus !== 'disabled';
    // Said only when something is wrong: a working wallet needs no announcement.
    const connection = {
      disabled: 'This is the free-play table. Demo chips are separate from your Scruple balance and cannot be withdrawn. Deposits, withdrawals and real play are at the Scruple table.',
      offline: 'The Scruple wallet is temporarily unavailable. Your balance and activity remain recorded. It will be checked again automatically.',
      paused: 'Scruple payments are paused. Your balance and activity remain recorded.',
    }[state.lightningStatus];
    let body = `<p class="wallet-amount wallet-balance-card">Available account balance<br><b class="wallet-balance">${gr(available)}</b><br><span class="wallet-balance-coins">${amounts.coins(available)}</span></p>`;
    body += identityHTML(state.account, state.userId);
    if (connection) body += `<p class="wallet-status wallet-connection is-${esc(state.lightningStatus)}" role="status">${connection}</p>`;
    let withdraw = '';
    if (!live) body += '<a class="wallet-btn" href="/">Go to the Scruple table</a>';
    else {
      const tableStack = Number(state.tableStackSats) || 0;
      if (tableStack > 0 || reserved > 0) body += `<ul class="wallet-history" aria-label="Funds summary">${tableStack > 0 ? `<li><span>At this table</span><span>${gr(tableStack)}</span></li>` : ''}${reserved > 0 ? `<li><span>Pending withdrawals</span><span>${gr(reserved)}</span></li>` : ''}</ul>`;
      body += incomingHTML(s);
      // Notes that still hold money are never folded away.
      if (e) body += ecashNotesHTML(e, noteOpen, 'Notes not collected yet');
      if (reserved - ecashOut > 0) body += `<p class="wallet-status" role="status">${gr(reserved - ecashOut)} is on its way out. A payment is final after ${Number(s.withdrawalConfirmations) || 2} confirmations. A pending payment cannot be sent again as a new withdrawal.</p>`;
      const depositOn = chain ? state.depositsEnabled : e.depositsEnabled;
      let actions = `<button class="wallet-btn" data-action="account-deposit"${depositOn ? '' : ' disabled'}>${chain ? 'Deposit Scruple' : 'Deposit ecash'}</button>`;
      // An empty stack is refilled from the account, into the same seat.
      if (state.seated && !tableStack && state.canBuyIn !== false && available > 0) actions += '<button class="wallet-btn secondary" data-action="account-buyin">Buy back in</button>';
      else if (state.seated) actions += '<button class="wallet-btn secondary" data-action="return-table-stack">Return table stack to account</button>';
      else if (state.canBuyIn !== false && !state.watchOnly && available > 0) actions += '<button class="wallet-btn secondary" data-action="account-buyin">Buy in at this table</button>';
      body += `<div class="wallet-row wallet-actions">${actions}</div>`;
      if (!depositOn && state.lightningStatus === 'ready') body += '<p class="wallet-status">New deposits are paused.</p>';
      if (state.seated && tableStack) body += `<p class="wallet-status wallet-fine">${state.canReturnStack ? 'Return your stack to your account before withdrawing it.' : 'Finish the current hand before returning your stack.'}</p>`;

      const fee = Number(s.withdrawalFeeGrains) || 0, min = Number(s.minWithdrawalGrains) || 0;
      const max = Math.min(available, Number(s.maxWithdrawalGrains) || available);
      if (state.error) withdraw += `<p class="wallet-status" role="status">${esc(state.error)}</p>`;
      else if (!state.withdrawalsEnabled) withdraw += `<button class="wallet-btn secondary" disabled>Withdraw Scruple</button>${state.lightningStatus !== 'ready' ? '' : '<p class="wallet-status" role="status">Withdrawals are temporarily unavailable. Your balance stays recorded. This view will check again automatically.</p>'}`;
      else if (available >= min && available > 0) withdraw += `<p class="wallet-status">Only your available account balance can be withdrawn. Scruple at a table must be returned to your account first.</p>
        <label for="scrupleAddress">Your Scruple address</label><input id="scrupleAddress" class="wallet-invoice-input" type="text" placeholder="${prefix(s.network)}…" autocomplete="off" spellcheck="false" autocapitalize="off" maxlength="200">
        <label for="withdrawalAmount">Amount in grains</label><input id="withdrawalAmount" class="wallet-invoice-input wallet-grains-input" type="number" min="${min}" max="${max}" step="1" value="${max}">
        <p class="wallet-status wallet-fine">A network fee of ${gr(fee)} comes out of this amount. Smallest withdrawal: ${gr(min)}. Payments usually arrive within ${(Number(s.withdrawalConfirmations) || 2) * 5 + 5} minutes.</p>
        <button class="wallet-btn" data-action="confirm-scruple-cashout">Withdraw Scruple</button>`;
      else if (available > 0) withdraw += `<p class="wallet-status">The smallest withdrawal is ${gr(min)}.</p>`;
      else withdraw += '<p class="wallet-status">No funds are available to withdraw.</p>';
      if (e) {
        // On-chain and ecash side by side; ecash alone where there is no chain.
        const tab = chain && options.withdrawTab !== 'ecash' ? 'onchain' : 'ecash';
        withdraw = tabsHTML('withdraw', tab, chain) + (tab === 'ecash' ? (state.error ? withdraw : ecashWithdrawHTML(state)) : withdraw);
      }
    }
    const sent = p => p.status === 'in_flight' ? (p.txid ? 'Sent · confirming' : 'In line to send') : (labels[p.status] || 'Checking status');
    let activity = '';
    if (e) activity += ecashNotesHTML(e, n => !noteOpen(n), 'Past ecash withdrawals');
    if (history.length) activity += `<h2 class="wallet-history-title">Recent withdrawals</h2><ul class="wallet-history">${history.map(p=>`<li><span>${gr(p.amount_sats)}${p.txid ? `<br><small class="wallet-txid" title="${esc(p.txid)}">tx ${esc(shortId(p.txid))}</small>` : ''}</span><span>${esc(sent(p))}</span></li>`).join('')}</ul>`;
    if (state.transfers?.length) activity += `<h2 class="wallet-history-title">Account activity</h2><ul class="wallet-history">${state.transfers.map(t => `<li><span>${esc(transferNames[t.kind] || t.kind)}</span><span>${gr(t.amount_sats)}</span></li>`).join('')}</ul>`;
    if (!activity) activity = '<p class="wallet-status">No account activity yet.</p>';
    // A problem with withdrawing is said in the open, not behind a fold.
    body += fold('walletWithdraw', 'Withdraw', withdraw, !!state.error);
    if (live) body += fold('walletHistory', 'History', activity, false);
    body += '<div class="wallet-foot"><p class="wallet-status wallet-fine"><s class="brand-old">Satoshi</s><span class="brand-new">Scruple</span>Stacks holds this Scruple for you. Keep access to your Nostr signing key; it controls access to this account.</p>';
    body += HELP_LINE + DISCLAIMER;
    body += '<button class="login-back-btn" data-action="refresh-cashout">Refresh balance</button></div>';
    return `<div class="wallet-account">${body}</div>`;
  }

  function cashoutHTML(state, options) {
    if (state.rail === 'scruple') return scrupleHTML(state, options);
    const history = (state.payments || []).slice(0,5);
    const pending = (state.payments || []).filter(p => ['reserved','in_flight','failed'].includes(p.status));
    const reservedSats = state.pendingWithdrawalSats ?? pending.reduce((sum,p)=>sum+p.amount_sats,0);
    const connection = {
      disabled: 'Lightning payments are not enabled yet. Your account is ready; deposits and withdrawals will open when payments are enabled. Demo chips are separate and cannot be withdrawn.',
      offline: 'Lightning is temporarily unavailable. Your balance and activity remain recorded. Payments will be checked again automatically.',
      paused: 'Lightning payments are paused. Your balance and activity remain recorded.',
      ready: 'Lightning payments are connected.',
    }[state.lightningStatus];
    let body = `<p class="wallet-amount wallet-balance-card">Available account balance<br><b class="wallet-balance">${fmt(state.availableSats)}</b></p>`;
    body += identityHTML(state.account, state.userId);
    if (connection) body += `<p class="wallet-status wallet-connection is-${esc(state.lightningStatus)}" role="status">${connection}</p>`;
    body += `<ul class="wallet-history" aria-label="Funds summary"><li><span>At this table</span><span>${fmt(state.tableStackSats || 0)}</span></li><li><span>Pending withdrawals</span><span>${fmt(reservedSats)}</span></li></ul>`;
    if (state.deposits?.some(row=>row.status==='pending' && !row.bolt11)) body += '<p class="wallet-status" role="status">We are checking your deposit invoice. Retry the deposit request to recover the same invoice. Your existing balance is unchanged.</p>';
    const hasInvoice = state.deposits?.some(row => row.status === 'pending' && row.bolt11 && row.expiresAt > Date.now()/1000);
    body += `<button class="wallet-btn secondary" data-action="account-deposit"${state.depositsEnabled ? '' : ' disabled'}>${hasInvoice ? 'View pending deposit' : 'Deposit bitcoin'}</button>`;
    if (!state.depositsEnabled && state.lightningStatus === 'ready') body += '<p class="wallet-status">New deposits are paused.</p>';
    if (state.seated) body += `<p class="wallet-status">At this table: ${fmt(state.tableStackSats)}. ${state.canReturnStack ? 'Return your stack to your account before withdrawing this bitcoin.' : 'Finish the current hand before returning your stack.'}</p><button class="wallet-btn secondary" data-action="return-table-stack">Return table stack to account</button>`;
    else if (state.canBuyIn !== false && !state.watchOnly && state.availableSats > 0) body += '<button class="wallet-btn secondary" data-action="account-buyin">Buy in at this table</button>';

    if (state.error) body += `<p class="wallet-status" role="status">${esc(state.error)}</p>`;
    else if (!state.withdrawalsEnabled) body += `<button class="wallet-btn secondary" disabled>Withdraw bitcoin</button>${connection && state.lightningStatus !== 'ready' ? '' : '<p class="wallet-status" role="status">Withdrawals are temporarily unavailable. Your balance stays recorded. This view will check again automatically.</p>'}`;
    else if (state.availableSats > 0) body += `<div class="wallet-amount">Withdraw from your account</div><p class="wallet-status">Only your available account balance can be withdrawn. Bitcoin at a table must be returned to your account first.</p>
      <label for="withdrawalAmount">Amount in bitcoin (sats)</label><input id="withdrawalAmount" class="wallet-invoice-input" type="number" min="1" max="${Number(state.availableSats)}" step="1" value="${Number(state.availableSats)}">
      <button class="wallet-btn" data-action="confirm-cashout">Receive in Lightning wallet</button>
      <details class="wallet-alternative"><summary>Use an invoice from another wallet</summary>
        <label for="cashoutInvoice">Create an invoice for up to ${fmt(state.availableSats)} in your receiving wallet.</label>
        <textarea id="cashoutInvoice" class="wallet-invoice-input" rows="3" placeholder="Paste your Lightning invoice" autocomplete="off" spellcheck="false" maxlength="10000"></textarea>
        <button class="wallet-btn secondary" data-action="confirm-pasted-cashout">Withdraw to this invoice</button>
      </details>`;
    else if (!reservedSats) body += '<p class="wallet-status">No funds are available to withdraw.</p>';
    if (reservedSats > 0) body += `<p class="wallet-status" role="status">${fmt(reservedSats)} is reserved for a payment. We are checking its final status; a timeout does not mean it failed. You can close this window and return later. A pending payment cannot be sent again as a new withdrawal.</p>`;
    if (state.deposits?.length) body += `<h2 class="wallet-history-title">Pending deposits</h2><ul class="wallet-history">${state.deposits.map(row => `<li><span>${fmt(row.amount_sats)}</span><span>${row.status === 'pending' ? (row.bolt11 ? (row.expiresAt > Date.now()/1000 ? 'Awaiting payment' : 'Checking expiry') : 'Preparing invoice') : 'Confirming deposit'}</span></li>`).join('')}</ul><p class="wallet-status">Deposits become available only after Lightning confirms payment.</p>`;
    if (history.length) body += `<h2 class="wallet-history-title">Recent withdrawals</h2><ul class="wallet-history">${history.map(p=>`<li><span>${fmt(p.amount_sats)}</span><span>${esc(labels[p.status] || 'Checking status')}</span></li>`).join('')}</ul>`;
    if (state.transfers?.length) body += `<h2 class="wallet-history-title">Account activity</h2><ul class="wallet-history">${state.transfers.map(t => `<li><span>${esc(({deposit:'Deposit',table_buyin:'Table buy-in',table_cashout:'Returned from table',withdrawal_reserved:'Withdrawal reserved',withdrawal_refunded:'Withdrawal returned',recovered_credit:'Recovered balance',identifier_purchase:'Username purchase'})[t.kind] || t.kind)}</span><span>${fmt(t.amount_sats)}</span></li>`).join('')}</ul>`;
    if (!state.transfers?.length && !history.length && !state.deposits?.length) body += '<p class="wallet-status">No account activity yet.</p>';
    body += '<p class="wallet-status wallet-custody">SatoshiStacks holds this bitcoin for you. Keep access to your Nostr signing key; it controls access to this account.</p>';
    return body + '<button class="login-back-btn" data-action="refresh-cashout">Refresh balance</button>';
  }
  const api = { cashoutHTML, depositHTML, incomingHTML, identityHTML, ecashDepositHTML, ecashNoteHTML, ecashNotesHTML, ecashQueueText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StacksWalletUI = api;
})(typeof window !== 'undefined' ? window : globalThis);
