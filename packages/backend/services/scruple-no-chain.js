'use strict';
/**
 * Stand-ins for the Scruple node and the hot-wallet helper on a site that runs
 * with the on-chain rail switched off (SCRUPLE_ONCHAIN_ENABLED=false), where
 * ecash is the only way in and out.
 *
 * services/scruple-payments.js still does everything else it does (accounts,
 * tables, the breaker, the books and solvency checks). It is simply shown an
 * empty chain: no coins, nothing waiting, and a wallet that owns no addresses
 * and refuses to make one or sign anything.
 */
const off = (code) => Object.assign(new Error('On-chain payments are switched off on this site'), { code });

function createNoChain({ network }) {
  const node = {
    async info() { return { network, height: 1, headerHeight: 1, tipHash: 'no-chain', txindex: true, connectedPeers: 1 }; },
    async utxos() { return new Map(); },
    async mempool() { return []; },
    async getTx() { return { status: 'not_found' }; },
    async submitTx() { return { accepted: false, error: 'on-chain payments are switched off' }; },
  };
  const teller = {
    async address() { throw off('WALLET'); },
    async addresses() { return []; },
    async parse() { throw off('WALLET'); },
    async prepare() { throw off('WALLET'); },
    async balance() { return { ok: true, total: 0, spendable: 0 }; },
  };
  return { node, teller };
}

module.exports = { createNoChain };
