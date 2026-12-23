/* Admin dashboard behaviour. Served as a file because the site's Content
   Security Policy blocks inline scripts and inline event handlers. */
    let authToken = null;

    // Authentication
    async function authenticate() {
      const password = document.getElementById('adminPassword').value;
      // Verify token against server
      try {
        const res = await fetch('/api/admin/players', {
          headers: { 'X-Admin-Token': password }
        });
        if (res.ok) {
          authToken = password;
          document.getElementById('authOverlay').style.display = 'none';
          document.getElementById('dashboard').style.display = 'block';
          loadDashboard();
        } else {
          document.getElementById('authError').textContent = 'Incorrect password';
        }
      } catch (e) {
        document.getElementById('authError').textContent = 'Server connection error';
      }
    }

    // Authenticated fetch helper — adds admin token to all requests
    function adminFetch(url, options = {}) {
      options.headers = { ...options.headers, 'X-Admin-Token': authToken };
      return fetch(url, options);
    }

    // HTML escape helper — prevents XSS from user-controlled DB values
    // Quotes are escaped too: values are also written inside attributes.
    function esc(str) {
      if (str == null) return '';
      return String(str).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }

    // Tab switching
    function switchTab(tabName, evt) {
      // Remove active class from all tabs and content
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));

      // Add active class to clicked tab and corresponding content
      if (evt && evt.target) {
        evt.target.classList.add('active');
      } else {
        // Programmatic call: activate the tab that owns this panel.
        document.querySelectorAll('.tab').forEach(t => { if (t.dataset.tab === tabName) t.classList.add('active'); });
      }
      document.getElementById(tabName).classList.add('active');
      
      // Load data for the tab
      if (tabName === 'players') loadPlayers();
      if (tabName === 'ipbans') loadIpBans();
      if (tabName === 'abuse') loadAbuseLog();
      if (tabName === 'tables') loadActiveTables();
      if (tabName === 'money') loadMoney();
      if (tabName === 'accounts') loadAccounts();
    }

    // Load dashboard
    async function loadDashboard() {
      loadSite();
      loadMoney();
      loadOverview();
      loadPlayers();
    }

    // Load overview stats
    async function loadOverview() {
      try {
        const statsResp = await fetch('/api/stats').then(r => r.json());
        const stats = statsResp.stats || statsResp; // Unwrap { success, stats } envelope
        document.getElementById('totalPlayers').textContent = stats.totalPlayers || 0;
        document.getElementById('totalHands').textContent = stats.totalHands || 0;
        
        // Load players to count active/banned
        const players = await adminFetch('/api/admin/players').then(r => r.json());
        const activePlayers = players.filter(p => !p.banned).length;
        const bannedPlayers = players.filter(p => p.banned).length;
        
        document.getElementById('activePlayers').textContent = activePlayers;
        document.getElementById('bannedPlayers').textContent = bannedPlayers;
        
        // Recent activity
        const abuseLog = await adminFetch('/api/admin/abuse-log?limit=5').then(r => r.json());
        const activityEl = document.getElementById('recentActivity');
        
        if (abuseLog.length === 0) {
          activityEl.innerHTML = '<div class="empty-state">No recent activity</div>';
        } else {
          activityEl.innerHTML = abuseLog.map(entry => `
            <div class="log-entry ${esc(entry.action_type)}">
              <div class="log-time">${new Date(entry.timestamp * 1000).toLocaleString()}</div>
              <div><strong>${esc(entry.action_type)}</strong>: ${esc(entry.user_id) || 'N/A'}</div>
            </div>
          `).join('');
        }
      } catch (error) {
        console.error('Error loading overview:', error);
      }
    }

    // Load players
    async function loadPlayers() {
      try {
        const players = await adminFetch('/api/admin/players').then(r => r.json());
        const tbody = document.getElementById('playersTable');
        
        if (players.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="empty-state">No players yet</td></tr>';
          return;
        }
        
        // Fetch abuse log ONCE to extract player IPs (avoids N+1)
        const playerIps = {};
        try {
          const allLogs = await adminFetch('/api/admin/abuse-log?limit=1000').then(r => r.json());
          for (const log of allLogs) {
            if (log.user_id && log.ip_address && !playerIps[log.user_id]) {
              playerIps[log.user_id] = log.ip_address;
            }
          }
        } catch (e) {
          console.error('Error fetching abuse log for IPs:', e);
        }
        
        tbody.innerHTML = players.map(p => {
          const winRate = p.hands_played > 0 ? ((p.hands_won / p.hands_played) * 100).toFixed(1) : '0.0';
          const status = p.banned ? '<span class="badge badge-banned">Banned</span>' : '<span class="badge badge-active">Active</span>';
          const actionBtn = p.banned
            ? `<button class="btn btn-unban" data-action="unban" data-userid="${esc(p.user_id)}">Unban</button>`
            : `<button class="btn btn-ban" data-action="ban" data-userid="${esc(p.user_id)}">Ban (+IP)</button>`;
          
          const playerIp = playerIps[p.user_id] || 'Unknown';
          
          return `
            <tr>
              <td><code>${esc(p.user_id.substring(0, 8))}...</code></td>
              <td><strong>${esc(p.username)}</strong></td>
              <td><code style="font-size: 11px;">${esc(playerIp)}</code></td>
              <td>${Number(p.hands_played) || 0}</td>
              <td>${Number(p.hands_won) || 0}</td>
              <td>${esc(winRate)}%</td>
              <td>${status}</td>
              <td>
                ${actionBtn}
                <button class="btn btn-view" data-action="view-hands" data-userid="${esc(p.user_id)}">View Hands</button>
              </td>
            </tr>
          `;
        }).join('');
      } catch (error) {
        console.error('Error loading players:', error);
      }
    }

    // Ban player
    async function banPlayer(userId) {
      if (!confirm('Are you sure you want to ban this player?')) return;
      
      try {
        await adminFetch('/api/admin/ban', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, reason: 'Admin action' })
        });
        
        alert('Player banned successfully');
        loadPlayers();
        loadOverview();
      } catch (error) {
        alert('Error banning player: ' + error.message);
      }
    }

    // Unban player
    async function unbanPlayer(userId) {
      if (!confirm('Are you sure you want to unban this player?')) return;
      
      try {
        await adminFetch('/api/admin/unban', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId })
        });
        
        alert('Player unbanned successfully');
        loadPlayers();
        loadOverview();
      } catch (error) {
        alert('Error unbanning player: ' + error.message);
      }
    }

    // Load IP bans
    async function loadIpBans() {
      try {
        const bans = await adminFetch('/api/admin/ip-bans').then(r => r.json());
        const tbody = document.getElementById('ipBansTable');
        
        if (bans.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No IP addresses banned</td></tr>';
          return;
        }
        
        tbody.innerHTML = bans.map(ban => {
          const bannedDate = new Date(ban.banned_at * 1000).toLocaleString();
          
          return `
            <tr>
              <td><code>${esc(ban.ip_address)}</code></td>
              <td>${esc(bannedDate)}</td>
              <td>${esc(ban.reason || 'No reason provided')}</td>
              <td>${esc(ban.banned_by || 'System')}</td>
              <td>
                <button class="btn btn-unban" data-action="unban-ip" data-ip="${esc(ban.ip_address)}">Unban</button>
              </td>
            </tr>
          `;
        }).join('');
      } catch (error) {
        console.error('Error loading IP bans:', error);
      }
    }

    // Ban IP manually
    async function banIpManual() {
      const ipAddress = document.getElementById('ipBanInput').value.trim();
      const reason = document.getElementById('ipBanReason').value.trim();
      
      if (!ipAddress) {
        alert('Please enter an IP address');
        return;
      }
      
      if (!reason) {
        alert('Please enter a reason for the ban');
        return;
      }
      
      try {
        await adminFetch('/api/admin/ban-ip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ipAddress, reason })
        });
        
        alert(`IP ${ipAddress} banned successfully`);
        document.getElementById('ipBanInput').value = '';
        document.getElementById('ipBanReason').value = '';
        loadIpBans();
        loadOverview();
      } catch (error) {
        alert('Error banning IP: ' + error.message);
      }
    }

    // Unban IP
    async function unbanIpFunction(ipAddress) {
      if (!confirm(`Are you sure you want to unban IP ${ipAddress}?`)) return;
      
      try {
        await adminFetch('/api/admin/unban-ip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ipAddress })
        });
        
        alert(`IP ${ipAddress} unbanned successfully`);
        loadIpBans();
        loadOverview();
      } catch (error) {
        alert('Error unbanning IP: ' + error.message);
      }
    }

    // Load abuse log
    async function loadAbuseLog() {
      try {
        const logs = await adminFetch('/api/admin/abuse-log?limit=50').then(r => r.json());
        const logEl = document.getElementById('abuseLog');
        
        if (logs.length === 0) {
          logEl.innerHTML = '<div class="empty-state">No abuse events logged</div>';
          return;
        }
        
        logEl.innerHTML = logs.map(entry => `
          <div class="log-entry ${esc(entry.action_type)}">
            <div class="log-time">${new Date(entry.timestamp * 1000).toLocaleString()}</div>
            <div>
              <strong>${esc(entry.action_type)}</strong>:
              User ${entry.user_id ? esc(entry.user_id.substring(0, 8)) + '...' : 'N/A'}
              ${entry.ip_address ? ' (IP: ' + esc(entry.ip_address) + ')' : ''}
            </div>
          </div>
        `).join('');
      } catch (error) {
        console.error('Error loading abuse log:', error);
      }
    }

    // Load active tables
    async function loadActiveTables() {
      try {
        const tables = await adminFetch('/api/admin/tables').then(r => r.json());
        const tablesEl = document.getElementById('activeTables');
        
        if (!tables || tables.length === 0) {
          tablesEl.innerHTML = '<div class="empty-state">No active tables</div>';
          return;
        }
        
        tablesEl.innerHTML = tables.map(table => `
          <div class="card">
            <h3>Table ${esc(table.id)}</h3>
            <p><strong>Players:</strong> ${(table.players || []).length}/6</p>
            <p><strong>Hand in progress:</strong> ${table.handInProgress ? 'Yes' : 'No'}</p>
            <p><strong>Game:</strong> ${esc(table.name || table.id)} · ${table.realMoney ? 'real money' : 'play money'} · blinds ${(table.blinds || []).map(Number).join(' / ')}</p>
            <p><strong>Stacks:</strong> ${(table.players || []).map(p => `${esc(p.username)} ${Number(p.stack).toLocaleString('en-US')}${p.sittingOut ? ' (sitting out)' : ''}`).join(' · ') || 'nobody seated'}</p>
            <p><strong>Pot:</strong> ${Number(table.pot || 0).toLocaleString('en-US')}</p>
          </div>
        `).join('');
      } catch (error) {
        console.error('Error loading tables:', error);
        document.getElementById('activeTables').innerHTML = '<div class="empty-state">Error loading tables</div>';
      }
    }

    // Search hands
    async function searchHands() {
      const userId = document.getElementById('handSearch').value.trim();
      if (!userId) {
        alert('Please enter a hand ID or player ID');
        return;
      }
      
      try {
        const byHand = document.getElementById('handSearchType').value === 'hand';
        const response = byHand ? await adminFetch(`/api/admin/hand/${encodeURIComponent(userId)}`) : await fetch(`/api/hands/${encodeURIComponent(userId)}`);
        const resp = await response.json();
        if (!response.ok) throw new Error(resp.error || 'History lookup failed');
        const hands = byHand ? (resp.hand ? [resp.hand] : []) : (resp.hands || []); // Unwrap { success, hands } envelope
        const historyEl = document.getElementById('handHistory');

        if (!hands || hands.length === 0) {
          historyEl.innerHTML = '<div class="empty-state">No matching hand history found</div>';
          return;
        }

        historyEl.innerHTML = hands.map(hand => `
          <div class="card">
            <h3>Hand #${esc(hand.hand_id)}</h3>
            <div class="hand-history">${esc(hand.hand_history)}</div>
            ${hand.cardsWithheld ? '<p><strong>This hand is still being played.</strong> Private cards are withheld until it is over.</p>' : ''}
            ${hand.players ? `<details><summary>${hand.cardsWithheld ? 'Player records' : 'Private cards and player records'}</summary><pre>${esc(JSON.stringify(hand.players,null,2))}</pre></details>` : ''}
            ${hand.events ? `<details><summary>Timestamped audit events</summary><pre>${esc(JSON.stringify(hand.events,null,2))}</pre></details>` : ''}
          </div>
        `).join('');
      } catch (error) {
        alert('Error loading hands: ' + error.message);
      }
    }

    // View player hands
    function viewPlayerHands(userId) {
      switchTab('hands'); // Programmatic call — no event, finds the tab by its data-tab
      document.getElementById('handSearchType').value = 'player';
      document.getElementById('handSearch').value = userId;
      searchHands();
    }

    // Search players
    function searchPlayers() {
      const query = document.getElementById('playerSearch').value.toLowerCase();
      const rows = document.querySelectorAll('#playersTable tr');
      
      rows.forEach(row => {
        const text = row.textContent.toLowerCase();
        row.style.display = text.includes(query) ? '' : 'none';
      });
    }

    // ---- Money ---------------------------------------------------------------
    let moneyUnit = 'sats';
    // Amounts: grains with the XSL value on hover, or sats.
    function amount(n) {
      const value = Number(n) || 0;
      if (moneyUnit !== 'grains') return `${value.toLocaleString('en-US')} sats`;
      return `<span class="num" title="${(value / 1e8).toFixed(8)} XSL">${value.toLocaleString('en-US')} gr</span>`;
    }
    const when = seconds => seconds ? new Date(seconds * 1000).toLocaleString() : '';
    const shortId = id => id ? `${esc(String(id).slice(0, 8))}…${esc(String(id).slice(-6))}` : '';
    const who = id => `<a href="#" class="mono" data-action="view-account" data-userid="${esc(id)}" title="${esc(id)}">${shortId(id)}</a>`;

    async function loadMoney() {
      try {
        const m = await adminFetch('/api/admin/money').then(r => r.json());
        if (m.success === false) throw new Error(m.error);
        moneyUnit = m.currency;
        // On a Scruple site the old name is crossed out here too.
        if (m.mode === 'scruple') document.getElementById('adminBrand').innerHTML = '<s style="opacity:.6;text-decoration-color:#ff2e7e">Satoshi</s> <em style="color:#fffbe8">Scruple</em> Stacks';
        const s = m.status || {}, b = m.books, banner = document.getElementById('moneyBanner');
        if (m.mode === 'play') banner.innerHTML = '<div class="money-banner warn">Play-money mode: no real deposits or withdrawals.</div>';
        else if (m.breaker.tripped) banner.innerHTML = `<div class="money-banner bad">Payments are PAUSED by the circuit breaker: ${esc(m.breaker.reason)}${m.breaker.since ? ` (since ${esc(when(m.breaker.since))})` : ''}.<br>Find out why before resuming. <button class="btn btn-unban" data-action="reset-breaker">Resume payments</button></div>`;
        else if (!m.cashierOpen) banner.innerHTML = '<div class="money-banner bad">The cashier is closed: the wallet or the Scruple node is not answering. Balances are safe; deposits and withdrawals wait.</div>';
        else if (s.ok === false) banner.innerHTML = `<div class="money-banner warn">The last wallet check did not pass (${esc(s.reason || 'unknown')}). If the next one fails too, payments pause.</div>`;
        else banner.innerHTML = `<div class="money-banner good">All good. Wallet covers what players are owed; books balance. Deposits ${m.depositsEnabled ? 'open' : 'paused'}, withdrawals ${m.withdrawalsEnabled ? 'open' : 'paused'}.${s.checkedAt ? ` Last check ${esc(new Date(s.checkedAt).toLocaleTimeString())}, block ${Number(s.height) || 0}.` : ''}</div>`;

        const stat = (value, label) => `<div class="stat-card"><span class="stat-value" style="font-size:24px">${value}</span><span class="stat-label">${label}</span></div>`;
        document.getElementById('moneyStats').innerHTML = [
          stat(amount(s.walletGrains ?? 0), m.ecash ? (m.ecash.onchain ? 'In the hot wallet and as ecash' : 'Held as ecash') : 'In the hot wallet'),
          stat(amount(s.owedGrains ?? (b ? b.owed : 0)), 'Owed to players'),
          stat(amount(s.surplusGrains ?? 0), 'Spare (yours)'),
          stat(amount(m.rake ? m.rake.totalGrains : 0), 'Rake earned, all time'),
          stat(Number(m.counts.accountsWithBalance) || 0, 'Accounts holding money'),
          stat(Number(m.counts.openWithdrawals) || 0, 'Withdrawals in progress'),
        ].join('');

        const r = m.rake;
        document.getElementById('rakeBox').innerHTML = !r ? '<div class="empty-state">No rake in this mode</div>' : `
          <dl class="money-list">
            <dt>Rate</dt><dd>${(r.bps / 100).toFixed(2)}% of each pot that sees a flop${r.capGrains ? `, at most ${amount(r.capGrains)} a hand` : ''}</dd>
            <dt>Last 24 hours</dt><dd>${amount(r.last24hGrains)}</dd>
            <dt>Last 7 days</dt><dd>${amount(r.last7dGrains)}</dd>
            <dt>All time</dt><dd>${amount(r.totalGrains)} from ${Number(r.handsRaked) || 0} hands</dd>
          </dl>
          ${r.recent.length ? `<details style="margin-top:14px"><summary>Latest raked hands</summary><table><thead><tr><th>When</th><th>Table</th><th>Pot</th><th>Rake</th><th>Hand</th></tr></thead><tbody>${r.recent.map(h => `<tr><td>${esc(when(h.created_at))}</td><td>${esc(h.table_id)}</td><td>${amount(h.pot_total)}</td><td>${amount(h.amount)}</td><td class="mono">${esc(h.hand_id)}</td></tr>`).join('')}</tbody></table></details>` : ''}`;

        document.getElementById('booksBox').innerHTML = !b ? '<div class="empty-state">Not available while the cashier is closed</div>' : `
          <dl class="money-list">
            <dt>Deposits credited</dt><dd>${amount(b.received)}</dd>
            <dt>Withdrawals paid</dt><dd>${amount(b.paidOut)}</dd>
            <dt>House income <small>(rake and usernames; nothing from payments)</small></dt><dd>${amount(b.revenue)}</dd>
            ${b.mintFees ? `<dt>Mint fees on cancelled notes <small>(paid by players, to the mint)</small></dt><dd>${amount(b.mintFees)}</dd>` : ''}
            <dt>So players should be owed</dt><dd>${amount(b.expectedOwed)}</dd>
            <dt>Players are owed</dt><dd>${amount(b.owed)}</dd>
            <dt>Difference</dt><dd class="${b.differenceSats === 0 ? 'up' : 'down'}">${amount(b.differenceSats)}${b.differenceSats === 0 ? ' ✓' : ''}</dd>
          </dl>`;

        // Ecash, on a site that offers it.
        const e = m.ecash;
        document.getElementById('ecashCard').hidden = !e;
        if (e) {
          const count = (n, word) => `${Number(n) || 0} ${word}${Number(n) === 1 ? '' : 's'}`;
          const bad = n => (Number(n) ? 'down' : '');
          document.getElementById('ecashBox').innerHTML = `
            <dl class="money-list">
              <dt>Mint</dt><dd>${esc(e.mintUrl)} <span class="mono" title="${esc(e.federationId)}">(${shortId(e.federationId)})</span>, status <span class="${e.mintStatus === 'ACTIVE' ? 'up' : 'down'}">${esc(e.mintStatus || 'not read yet')}</span></dd>
              <dt>House ecash balance</dt><dd>${e.houseGrains === null ? 'not read yet' : amount(e.houseGrains)}${e.readAt ? ` <small>(read ${esc(new Date(e.readAt).toLocaleTimeString())})</small>` : ''}</dd>
              <dt>Uncollected notes</dt><dd>${amount(e.uncollected.grains)} in ${count(e.uncollected.count, 'note')}${e.uncollected.oldestIssuedAt ? `, oldest from ${esc(when(e.uncollected.oldestIssuedAt))}` : ''}</dd>
              <dt>Counted as wallet</dt><dd>${e.walletGrains === null ? 'not read yet' : amount(e.walletGrains)} <small>(balance plus uncollected notes)</small></dd>
              <dt>Deposited as ecash</dt><dd>${amount(e.deposits.grains)} in ${count(e.deposits.count, 'deposit')}</dd>
              <dt>Withdrawn as ecash</dt><dd>${amount(e.withdrawals.grains)} in ${count(e.withdrawals.count, 'note')}</dd>
              <dt>Mint fees players have paid <small>(to the mint, none to the site)</small></dt><dd>${amount(e.playerMintFeesGrains)}</dd>
              <dt>Mint fees the house has paid <small>(your own withdrawals; should not grow from players)</small></dt><dd>${amount(e.swapFeesPaidGrains)}</dd>
              <dt>Deposits still pending</dt><dd class="${bad(e.pendingDeposits.count)}">${count(e.pendingDeposits.count, 'deposit')}${e.pendingDeposits.count ? `, ${amount(e.pendingDeposits.grains)}` : ''}</dd>
              <dt>Withdrawals waiting for a note</dt><dd class="${bad(e.waitingWithdrawals.count)}">${count(e.waitingWithdrawals.count, 'withdrawal')}${e.waitingWithdrawals.count ? `, ${amount(e.waitingWithdrawals.grains)}` : ''}</dd>
              <dt>Needs your review</dt><dd class="${bad(e.review.count + e.lostSends)}">${count(e.review.count, 'withdrawal')}${e.review.count ? `, ${amount(e.review.grains)}` : ''}${e.lostSends ? `; the helper reports ${count(e.lostSends, 'lost note')}` : ''}</dd>
            </dl>
            <details style="margin-top:14px"><summary>Latest ecash deposits</summary>${e.recentDeposits.length ? `<table><thead><tr><th>#</th><th>When</th><th>Player</th><th>Amount</th><th>Fee</th><th>State</th><th>Note</th></tr></thead><tbody>${e.recentDeposits.map(d => `<tr>
              <td>${Number(d.id)}</td><td>${esc(when(d.created_at))}</td><td>${who(d.user_id)}</td><td>${amount(d.amount)}</td><td>${d.fee === null ? '' : amount(d.fee)}</td>
              <td class="${d.state === 'DONE' ? '' : 'down'}">${esc(d.state)}${d.last_error ? `<br><small>${esc(d.last_error)}</small>` : ''}</td><td class="mono">${esc(d.note)}…</td></tr>`).join('')}</tbody></table>` : '<div class="empty-state">None yet</div>'}</details>
            <details style="margin-top:8px"><summary>Latest ecash withdrawals</summary>${e.recentWithdrawals.length ? `<table><thead><tr><th>#</th><th>When</th><th>Player</th><th>Amount</th><th>Fee</th><th>State</th><th>Collected</th></tr></thead><tbody>${e.recentWithdrawals.map(w => `<tr>
              <td>${Number(w.id)}</td><td>${esc(when(w.created_at))}</td><td>${who(w.user_id)}</td><td>${amount(w.amount)}</td><td>${w.fee === null ? '' : amount(w.fee)}</td>
              <td class="${['UNCLAIMED', 'COLLECTED'].includes(w.state) ? '' : 'down'}">${esc(w.state)}${w.last_error ? `<br><small>${esc(w.last_error)}</small>` : ''}</td><td>${w.state === 'RESERVED' && ['INSUFFICIENT_FUNDS', 'MINT_MIGRATING'].includes(w.last_error) ? `<button class="btn btn-view" data-action="ecash-cancel-waiting" data-id="${Number(w.id)}">Return to player</button>` : esc(when(w.collected_at))}</td></tr>`).join('')}</tbody></table>` : '<div class="empty-state">None yet</div>'}</details>`;
        }

        // The owner's own withdrawals of spare house money. Only the numbers and
        // the list are redrawn here: an amount being typed, or a note on show, stays.
        document.getElementById('ownerCard').hidden = !(e && e.house);
        if (e && e.house) {
          const h = e.house;
          document.getElementById('ownerNumbers').innerHTML = `
            <dt>Spare right now</dt><dd>${h.spareGrains === null ? 'not known yet' : amount(h.spareGrains)}</dd>
            <dt>Kept back for mint fees</dt><dd>${amount(h.reserveGrains)}</dd>
            <dt>You can take out</dt><dd class="${h.availableGrains > 0 ? 'up' : ''}">${amount(h.availableGrains)}${h.reason ? ` <small>(${esc(h.reason)})</small>` : ''}</dd>
            <dt>Taken out so far</dt><dd>${amount(h.taken.grains)} in ${Number(h.taken.count) || 0} note${Number(h.taken.count) === 1 ? '' : 's'}</dd>`;
          const labels = { preparing: 'Being prepared', ready: 'Ready: not imported yet', collected: 'Imported by a wallet', failed: 'Not made (nothing left the wallet)', review: 'Needs a manual check' };
          document.getElementById('ownerList').innerHTML = h.withdrawals.length ? `<table><thead><tr><th>#</th><th>When</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${h.withdrawals.map(w => `<tr>
            <td>${Number(w.id)}</td><td>${esc(when(w.createdAt))}</td><td>${amount(w.amountGrains)}</td>
            <td class="${['ready', 'collected'].includes(w.status) ? '' : 'down'}">${esc(labels[w.status] || w.status)}${w.lastError ? `<br><small>${esc(w.lastError)}</small>` : ''}</td>
            <td>${w.status === 'ready' ? `<button class="btn btn-view" data-action="owner-show-note" data-request="${esc(w.requestId)}">Show note</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '';
        }

        const tx = t => t ? `<span class="mono" title="${esc(t)}">${shortId(t)}</span>` : '<span style="color:var(--text-dim)">not signed yet</span>';
        document.getElementById('withdrawalsTable').innerHTML = m.withdrawals.length ? m.withdrawals.map(w => `<tr>
          <td>${Number(w.id)}</td><td>${esc(when(w.created_at))}</td><td>${who(w.user_id)}</td><td>${amount(w.amount_sats)}</td>
          <td>${esc(w.status)}${w.last_error ? `<br><small class="down">${esc(w.last_error)}</small>` : ''}</td>
          <td class="mono" title="${esc(w.address || '')}">${w.ecash ? 'ecash note' : shortId(w.address)}</td><td>${w.ecash ? '' : tx(w.txid)}</td></tr>`).join('')
          : '<tr><td colspan="7" class="empty-state">No withdrawals yet</td></tr>';
        document.getElementById('depositsTable').innerHTML = m.deposits.length ? m.deposits.map(d => `<tr>
          <td>${Number(d.id)}</td><td>${esc(when(d.created_at))}</td><td>${who(d.user_id)}</td><td>${amount(d.amount_sats)}</td>
          <td>${esc(d.status)}</td><td class="mono" title="${esc(d.payment_hash)}">${shortId(d.payment_hash)}</td></tr>`).join('')
          : '<tr><td colspan="6" class="empty-state">No deposits yet</td></tr>';
        const set = m.settings;
        document.getElementById('instantBox').innerHTML = !set ? '<div class="empty-state">Not used in this mode</div>'
          : !set.instantDeposits ? '<div class="empty-state">Switched off: every deposit waits for confirmations.</div>'
          : `<p class="money-note">${set.instantDepositMaxGrains || set.instantExposureCapGrains
              ? `Up to ${set.instantDepositMaxGrains ? amount(set.instantDepositMaxGrains) : 'any amount'} per deposit, ${set.instantExposureCapGrains ? amount(set.instantExposureCapGrains) : 'no limit'} waiting in total. Deposits past a limit wait for ${Number(set.depositConfirmations)} confirmations.`
              : 'Every deposit is credited on arrival, whatever its size.'}</p>` + (m.instantCredits.length
            ? `<table><thead><tr><th>Credited</th><th>Player</th><th>Amount</th><th>State</th><th>Payment</th></tr></thead><tbody>${m.instantCredits.map(i => `<tr>
              <td>${esc(when(i.credited_at))}</td><td>${who(i.user_id)}</td><td>${amount(i.amount)}</td>
              <td class="${i.missing_since ? 'down' : ''}">${i.missing_since ? `MISSING since ${esc(when(i.missing_since))}${i.reclaimed ? `; ${amount(i.reclaimed)} taken back` : ''}` : 'waiting to be buried'}</td>
              <td class="mono" title="${esc(i.txid)}">${shortId(i.txid)}</td></tr>`).join('')}</tbody></table>`
            : '<div class="empty-state">None waiting right now</div>');
      } catch (error) {
        document.getElementById('moneyBanner').innerHTML = `<div class="money-banner bad">Could not load the money view: ${esc(error.message)}</div>`;
      }
    }

    // ---- Site open / closed for construction ---------------------------------
    async function loadSite() {
      const el = document.getElementById('siteBanner');
      try {
        const s = await adminFetch('/api/admin/site').then(r => r.json());
        if (s.success === false) throw new Error(s.error);
        const friendsButton = '<button class="btn btn-unban" data-action="site-friends" style="margin-left:10px">Friends only</button>';
        el.innerHTML = s.closed
          ? `<div class="money-banner warn">🚧 The site is CLOSED: visitors see the "under construction" screen and nobody can sit down${s.since ? ` (since ${esc(new Date(s.since).toLocaleString())})` : ''}. ${friendsButton}<button class="btn btn-unban" data-action="site-open" style="margin-left:10px">Reopen the site</button></div>`
          : s.mode === 'friends'
          ? `<div class="money-banner warn">🚧 FRIENDS ONLY: the front page shows "under construction", and the table works for anyone who has its link (${esc(location.origin)}/silo1m). The link is not a lock: anyone who knows it can play. <button class="btn btn-ban" data-action="site-close" style="margin-left:10px">Close for construction</button><button class="btn btn-unban" data-action="site-open" style="margin-left:10px">Open to everyone</button></div>`
          : `<div class="money-banner good">The site is open. <button class="btn btn-ban" data-action="site-close" style="margin-left:10px">Close for construction</button>${friendsButton}</div>`;
      } catch (error) {
        el.innerHTML = `<div class="money-banner bad">Could not read whether the site is open: ${esc(error.message)}</div>`;
      }
    }
    async function setSiteClosed(closed, friends = false) {
      if (!confirm(friends
        ? 'Friends only?\n\nThe front page keeps the "under construction" screen. The table works, with real grains, for anyone who has its link.'
        : closed
        ? 'Close the site?\n\nEvery visitor will see the "under construction" screen and nobody will be able to sit down until you reopen it.'
        : 'Reopen the site?\n\nThe table and the cashier become available to everyone again.')) return;
      const res = await adminFetch('/api/admin/site', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(friends ? { mode: 'friends' } : { closed }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) alert(data.error || 'Could not change it.');
      loadSite();
    }

    // ---- The owner's spare, taken out as an ecash note --------------------------
    // The request id is kept until the server has answered, so pressing the
    // button again after a lost connection asks for the same note, not a second one.
    let ownerRequest = null;
    function showOwnerNote(w) {
      const box = document.getElementById('ownerResult');
      if (!w.note) {
        box.innerHTML = `<div class="money-banner ${w.status === 'collected' ? 'good' : 'bad'}">${w.status === 'collected' ? 'That note has already been imported by a wallet.'
          : w.status === 'preparing' ? 'The note is still being prepared. It appears in the list below within a minute.'
          : `No note was made${w.lastError ? ` (${esc(w.lastError)})` : ''}.`}</div>`;
        return;
      }
      box.innerHTML = `<div class="owner-note"><p><b>${amount(w.amountGrains)}</b> as an ecash note. Import it into your Scruple wallet: your wallet receives the full amount.</p>
        <textarea id="ownerNoteText" readonly></textarea>
        <p><button class="btn btn-search" data-action="owner-copy-note">Copy note</button> <button class="btn btn-view" data-action="owner-hide-note">Hide</button></p>
        <p class="money-note">This note is money: whoever imports it first has it. It stays listed below, and can be shown again, until a wallet has imported it.</p></div>`;
      document.getElementById('ownerNoteText').value = w.note;
    }
    async function ownerWithdraw() {
      const input = document.getElementById('ownerAmount');
      const grains = Number(String(input.value).replace(/[\s,]/g, ''));
      if (!Number.isSafeInteger(grains) || grains <= 0) { alert('Enter a whole number of grains.'); return; }
      if (!confirm(`Take ${grains.toLocaleString('en-US')} grains out of the site as an ecash note?\n\nIt comes out of your spare, never out of what players are owed.`)) return;
      if (!ownerRequest || ownerRequest.grains !== grains) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        ownerRequest = { grains, id: `owner-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}` };
      }
      const box = document.getElementById('ownerResult');
      box.innerHTML = '<div class="money-note">Making your note. This takes a few seconds…</div>';
      try {
        const res = await adminFetch('/api/admin/house/ecash-withdrawal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: grains, requestId: ownerRequest.id }) });
        const data = await res.json();
        if (!res.ok || !data.success) { ownerRequest = null; box.innerHTML = `<div class="money-banner bad">${esc(data.error || 'It could not be done.')}</div>`; return; }
        ownerRequest = null;
        input.value = '';
        showOwnerNote(data.withdrawal);
      } catch (error) {
        box.innerHTML = '<div class="money-banner bad">The server did not answer. Press the button again with the same amount: you will get the same note, never a second one.</div>';
      }
      loadMoney();
    }
    async function ownerShowNote(requestId) {
      const res = await adminFetch('/api/admin/house/ecash-note', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) { alert(data.error || 'Could not show the note.'); return; }
      showOwnerNote(data.withdrawal);
    }
    async function ownerCopyNote() {
      const text = document.getElementById('ownerNoteText');
      if (!text) return;
      try { await navigator.clipboard.writeText(text.value); } catch (_) { text.select(); document.execCommand('copy'); }
    }

    // A withdrawal waiting for ecash: nothing was sent, so it can be handed back.
    async function cancelWaitingEcash(id) {
      if (!confirm('Return this waiting withdrawal to the player\'s account?\n\nNo note was made for it. The full amount goes back to their balance.')) return;
      const res = await adminFetch('/api/admin/ecash/cancel-waiting', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: Number(id) }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) alert(data.error || 'It could not be returned.');
      loadMoney();
    }

    async function resetBreaker() {
      if (!confirm('Resume deposits, withdrawals and buy-ins?\n\nOnly do this once you know why payments were paused.')) return;
      const res = await adminFetch('/api/admin/breaker/reset', { method: 'POST' });
      if (!res.ok) alert('Could not resume payments.');
      loadMoney();
    }

    // ---- Accounts ------------------------------------------------------------
    async function loadAccounts() {
      try {
        const data = await adminFetch('/api/admin/accounts').then(r => r.json());
        if (data.success === false) throw new Error(data.error);
        moneyUnit = data.currency;
        const tbody = document.getElementById('accountsTable');
        if (!data.accounts.length) { tbody.innerHTML = '<tr><td colspan="10" class="empty-state">No accounts yet</td></tr>'; return; }
        tbody.innerHTML = data.accounts.map(a => `<tr>
          <td><strong>${esc(a.username || 'unnamed')}</strong>${a.banned ? ' <span class="badge badge-banned">Banned</span>' : ''}<br>${who(a.userId)}</td>
          <td>${amount(a.balance)}</td><td>${amount(a.atTables)}</td><td>${amount(a.pendingWithdrawals)}</td><td><strong>${amount(a.owed)}</strong></td>
          <td>${amount(a.deposited)}</td><td>${amount(a.withdrawn)}</td>
          <td class="${a.net > 0 ? 'up' : a.net < 0 ? 'down' : ''}">${a.net > 0 ? '+' : ''}${amount(a.net)}</td>
          <td>${esc(when(a.lastSeen))}</td>
          <td><button class="btn btn-view" data-action="view-account" data-userid="${esc(a.userId)}">Details</button></td></tr>`).join('');
        searchAccounts();
      } catch (error) {
        document.getElementById('accountsTable').innerHTML = `<tr><td colspan="10" class="empty-state">Could not load accounts: ${esc(error.message)}</td></tr>`;
      }
    }
    function searchAccounts() {
      const query = document.getElementById('accountSearch').value.toLowerCase();
      document.querySelectorAll('#accountsTable tr').forEach(row => { row.style.display = row.textContent.toLowerCase().includes(query) || row.innerHTML.toLowerCase().includes(query) ? '' : 'none'; });
    }
    const TRANSFER_NAMES = { deposit: 'Deposit credited', table_buyin: 'Bought in at a table', table_cashout: 'Returned from a table',
      withdrawal_reserved: 'Withdrawal requested', withdrawal_refunded: 'Withdrawal refunded', recovered_credit: 'Recovered credit', identifier_purchase: 'Username purchase' };
    async function viewAccount(userId) {
      switchTab('accounts');
      const box = document.getElementById('accountDetail');
      box.innerHTML = '<div class="card">Loading...</div>';
      try {
        const res = await adminFetch(`/api/admin/accounts/${encodeURIComponent(userId)}`);
        const a = await res.json();
        if (!res.ok) throw new Error(a.error || 'Lookup failed');
        moneyUnit = a.currency;
        const p = a.player;
        box.innerHTML = `<div class="card"><h2>${esc(p?.username || 'Unnamed player')}</h2>
          <dl class="money-list">
            <dt>Player id</dt><dd class="mono">${esc(a.userId)}</dd>
            <dt>Balance</dt><dd>${amount(a.balance)}</dd>
            <dt>At tables</dt><dd>${a.tables.length ? a.tables.map(t => `${esc(t.tableId)}: ${amount(t.stack)}`).join(', ') : 'not seated'}</dd>
            ${a.depositAddress ? `<dt>Deposit address</dt><dd class="mono">${esc(a.depositAddress)}</dd>` : ''}
            ${p ? `<dt>Hands</dt><dd>${Number(p.hands_played) || 0} played, ${Number(p.hands_won) || 0} won</dd><dt>First / last seen</dt><dd>${esc(when(p.first_seen))} / ${esc(when(p.last_seen))}</dd><dt>Status</dt><dd>${p.banned ? 'Banned' : 'Active'}</dd>` : ''}
          </dl>
          <p style="margin-top:14px">${p ? (p.banned ? `<button class="btn btn-unban" data-action="unban" data-userid="${esc(a.userId)}">Unban</button>` : `<button class="btn btn-ban" data-action="ban" data-userid="${esc(a.userId)}">Ban (+IP)</button>`) : ''}
            <button class="btn btn-view" data-action="view-hands" data-userid="${esc(a.userId)}">View hands</button></p>
          <h3 style="margin:18px 0 8px">Deposits and withdrawals</h3>
          ${a.ledger.length ? `<table><thead><tr><th>#</th><th>When</th><th>Kind</th><th>Amount</th><th>Status</th><th>Details</th></tr></thead><tbody>${a.ledger.map(l => `<tr>
            <td>${Number(l.id)}</td><td>${esc(when(l.created_at))}</td><td>${esc(l.direction)}</td><td>${amount(l.amount_sats)}</td><td>${esc(l.status)}</td>
            <td class="mono">${l.direction === 'withdrawal' ? `to ${shortId(l.address)}${l.txid ? ` · tx <span title="${esc(l.txid)}">${shortId(l.txid)}</span>` : ''}${l.last_error ? `<br><span class="down">${esc(l.last_error)}</span>` : ''}` : `<span title="${esc(l.payment_hash || '')}">${shortId(l.payment_hash)}</span>`}</td></tr>`).join('')}</tbody></table>` : '<div class="empty-state">None</div>'}
          <h3 style="margin:18px 0 8px">Account activity</h3>
          ${a.transfers.length ? `<table><thead><tr><th>When</th><th>What</th><th>Amount</th></tr></thead><tbody>${a.transfers.map(t => `<tr>
            <td>${esc(when(t.created_at))}</td><td>${esc(TRANSFER_NAMES[t.kind] || t.kind)}</td><td>${amount(t.amount_sats)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty-state">None</div>'}
        </div>`;
        box.scrollIntoView({ behavior: 'smooth' });
      } catch (error) {
        box.innerHTML = `<div class="card">Could not load this account: ${esc(error.message)}</div>`;
      }
    }

    // Refresh all
    function refreshAll() {
      loadSite();
      loadMoney();
      loadAccounts();
      loadOverview();
      loadPlayers();
      loadAbuseLog();
      loadActiveTables();
    }

    // Delegated click handler for dynamic admin buttons (avoids inline onclick XSS risk)
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'login') authenticate();
      else if (action === 'refresh-all') refreshAll();
      else if (action === 'tab') switchTab(btn.dataset.tab, { target: btn });
      else if (action === 'search-players') searchPlayers();
      else if (action === 'ban-ip') banIpManual();
      else if (action === 'search-hands') searchHands();
      else if (action === 'ban') banPlayer(btn.dataset.userid);
      else if (action === 'unban') unbanPlayer(btn.dataset.userid);
      else if (action === 'view-hands') viewPlayerHands(btn.dataset.userid);
      else if (action === 'unban-ip') unbanIpFunction(btn.dataset.ip);
      else if (action === 'reset-breaker') resetBreaker();
      else if (action === 'ecash-cancel-waiting') cancelWaitingEcash(btn.dataset.id);
      else if (action === 'owner-withdraw') ownerWithdraw();
      else if (action === 'owner-show-note') ownerShowNote(btn.dataset.request);
      else if (action === 'owner-copy-note') ownerCopyNote();
      else if (action === 'owner-hide-note') document.getElementById('ownerResult').innerHTML = '';
      else if (action === 'site-close') setSiteClosed(true);
      else if (action === 'site-open') setSiteClosed(false);
      else if (action === 'site-friends') setSiteClosed(false, true);
      else if (action === 'search-accounts') searchAccounts();
      else if (action === 'view-account') { e.preventDefault(); viewAccount(btn.dataset.userid); }
    });

    document.getElementById('adminPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') authenticate(); });

    // Auto-refresh every 30 seconds
    setInterval(() => {
      if (authToken) {
        loadSite();
        loadOverview();
        if (document.getElementById('money').classList.contains('active')) loadMoney();
      }
    }, 30000);
  