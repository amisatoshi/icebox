"use strict";
/*
 * Demo mode: a simulated Icebox backend with pretend devices and test coins.
 *
 * It answers the same commands as the real Rust side, so the whole app can be tried without
 * owning Frostsnap devices — for workshops, demos and onboarding. Nothing here touches USB, the
 * network or the real wallet database; it all lives in memory and is gone on exit.
 *
 * createIceboxDemo(emit, options) returns { invoke(cmd, args) }. `emit(event)` delivers events
 * exactly as the Rust side would.
 */
window.createIceboxDemo = function createIceboxDemo(emit, options) {
  const opts = options || {};
  const later = (ms, fn) => setTimeout(fn, ms);
  const send = (payload) => later(0, () => emit(payload));
  const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  const now = () => Math.floor(Date.now() / 1000);

  const device = (extra) => Object.assign({
    id: (Math.random() < 0.5 ? "02" : "03") + hex(64),
    name: null, needs_name: true, ready: true, nonces: 0,
    firmware_digest: hex(64), firmware: "v0.4.0", firmware_status: "expected",
  }, extra || {});

  const devs = [device(), device(), device()];
  if (opts.extraDevices) {
    // used by the developer preview to show the warning states
    devs.push(device({ firmware: "v0.3.0", firmware_status: "older" }));
    devs.push(device({ ready: false }));
  }

  const keys = [];
  const wallets = {};   // key_id -> { height, txs, nextIndex }
  let sessions = [];
  let pending = null;
  let pendingSend = null;
  const previewNames = {};
  // Restore scan: which devices hold which (pretend) wallet shares.
  let scanning = false;
  let hideBalance = false;
  const btcpayAhead = {};
  let priceSettings = { enabled: false, currency: "GBP", manual_code: null, manual_price: null };
  const oldWallet = { name: "Old savings", network: "signet", threshold: 2, groupId: "demo-old:" + hex(64) };
  const heldBy = {};    // device id -> [{ groupId, name, network, threshold, share }]
  let savedRestores = []; // [{ restoration_id, groupId, name, network, threshold, devices: [{ id, share_number }] }]
  let olderPlugged = 0;   // how many of the older wallet's two devices have been plugged in

  const savedView = (r) => {
    const found = r.devices.length; const restorable = found >= r.threshold;
    return {
      restoration_id: r.restoration_id, name: r.name, network: r.network, threshold: r.threshold, found, incompatible: 0, restorable,
      devices: r.devices.map((d) => { const dev = devs.find((x) => x.id === d.id); return { id: d.id, name: dev ? dev.name : d.name, share_number: d.share_number, fits: restorable ? "yes" : "unknown", connected: !!dev }; }),
    };
  };
  // Like the real app: devices that belong to a saved restore are recorded in it as they answer.
  const absorb = () => {
    for (const r of savedRestores) for (const d of devs) for (const h of heldBy[d.id] || []) {
      if (h.groupId === r.groupId && !r.devices.some((x) => x.id === d.id)) r.devices.push({ id: d.id, name: d.name, share_number: h.share });
    }
  };

  const emitDevices = () => devs.forEach((d) => (d.needs_name = !d.name)) || send({ kind: "devices", devices: devs });
  const emitKeys = () => send({ kind: "keys", keys });
  // Labels, per wallet: "kind ref" -> { kind, reference, label }. Gone on exit, like everything here.
  const labelsByKey = {};
  const labelsOf = (keyId) => (labelsByKey[keyId] = labelsByKey[keyId] || {});
  const labelFor = (keyId, kind, ref) => { const l = labelsOf(keyId)[kind + " " + ref]; return l ? l.label : null; };
  const findKey = (keyId) => keys.find((k) => k.key_id === keyId);

  function address(network, index) {
    const prefix = network === "bitcoin" ? "bc1p" : "tb1p";
    // deterministic per index so "the same address" stays the same
    let h = "", x = index * 2654435761 >>> 0;
    while (h.length < 58) { x = (x * 1103515245 + 12345) >>> 0; h += x.toString(32); }
    return prefix + h.slice(0, 58).replace(/[^a-z0-9]/g, "q");
  }

  function qr(text) {
    // a decorative pattern, not a scannable code: the demo address isn't real anyway
    let cells = "";
    for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
      const finder = (x < 7 && y < 7) || (x > 13 && y < 7) || (x < 7 && y > 13);
      const on = finder ? (x % 6 === 0 || y % 6 === 0 || (x % 14 > 1 && x % 14 < 5 && y % 14 > 1 && y % 14 < 5) || x === 20 || y === 20)
        : ((text.charCodeAt((x * 21 + y) % text.length) + x * y) % 3 === 0);
      if (on) cells += `<rect x="${x}" y="${y}" width="1" height="1"/>`;
    }
    // Deliberately unscannable and labelled: a scannable demo address could lead someone to send
    // real coins to an address nobody can spend from.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 25 25"><rect x="-2" y="-2" width="25" height="25" fill="#fff"/>${cells}`
      + `<rect x="-2" y="8" width="25" height="5" fill="#f7931a"/>`
      + `<text x="10.5" y="11.6" font-family="sans-serif" font-size="2.6" font-weight="700" text-anchor="middle" fill="#1b1204">DEMO - NOT REAL</text></svg>`;
    return "data:image/svg+xml;base64," + btoa(svg);
  }

  function walletView(keyId) {
    const k = findKey(keyId); const w = wallets[keyId];
    let balance = 0, pendingIncoming = 0;
    for (const tx of w.txs) {
      if (tx.confirmations === 0 && tx.net_value > 0) pendingIncoming += tx.net_value;
      else balance += tx.net_value;
    }
    return { key_id: keyId, network: k.network, height: w.height, balance, pending_incoming: pendingIncoming, txs: w.txs.slice().reverse().map((t) => ({ ...t, label: labelFor(keyId, "tx", t.txid) })) };
  }

  function signingEvent(s) {
    send({
      kind: "signing", session_id: s.session_id, got_shares: s.got_shares.slice(), needed_from: s.signers.slice(),
      connected_but_need_request: s.signers.filter((id) => !s.got_shares.includes(id) && !s.asked.includes(id) && devs.some((d) => d.id === id && d.ready)),
      finished: s.signed, aborted: null,
    });
  }

  const handlers = {
    startup_status: () => "ok",
    app_info: () => ({ version: "0.5.1", frostsnap_rev: "233f93b6d4ad16552596fad4f80e7a44b9fe4c60", expected_firmware: "v0.4.0", data_dir: "(demo mode: nothing is saved)" }),
    data_dir: () => "(demo mode: nothing is saved)",
    list_devices: () => devs,
    list_keys: () => keys,

    // Like real devices, the name only shows on the device's screen while typing; it's saved
    // to the device when the wallet is created.
    preview_device_name: ({ deviceId, name }) => { previewNames[deviceId] = name; },

    replenish_nonces: ({ deviceIds }) => {
      let done = 0; const total = deviceIds.length * 4;
      const tick = () => {
        done += 2;
        send({ kind: "nonces", devices: deviceIds, completed_streams: Math.min(done, total), total_streams: total, finished: done >= total, aborted: false });
        if (done < total) later(140, tick);
        else { devs.forEach((d) => { if (deviceIds.includes(d.id)) d.nonces = 16; }); emitDevices(); }
      };
      later(100, tick);
    },

    start_restore_scan: () => { scanning = true; later(600, () => send({ kind: "restore_scan_changed" })); },
    restore_candidates: () => {
      if (scanning) absorb();
      const groups = {};
      const add = (groupId, name, network, threshold, d, share, status) => {
        const g = groups[groupId] = groups[groupId] || { group_id: groupId, name, network, threshold, found: 0, status, devices: [] };
        g.devices.push({ id: d.id, name: d.name, share_number: share, connected: true }); g.found = g.devices.length;
      };
      for (const k of keys) k.devices.forEach((kd) => { const d = devs.find((x) => x.id === kd.id); if (d) add(k.key_id + ":demo", k.name, k.network, k.threshold, d, kd.share_index, "already_here"); });
      for (const d of devs) for (const h of heldBy[d.id] || []) add(h.groupId, h.name, h.network, h.threshold, d, h.share, "need_more");
      const list = Object.values(groups);
      list.forEach((g) => {
        if (g.status === "already_here") return;
        const saved = savedRestores.find((r) => r.groupId === g.group_id);
        g.status = saved ? "saved" : g.found >= g.threshold ? "ready" : "need_more";
      });
      const asked = devs.filter((d) => d.ready);
      return { answered: scanning ? asked.map((d) => d.id) : [], waiting: [], candidates: list, saved: savedRestores.map(savedView) };
    },
    saved_restores: () => savedRestores.map(savedView),
    clear_device_screens: () => null,
    add_devices_to_wallet: () => 0,
    save_restore: ({ groupId }) => {
      if (groupId !== oldWallet.groupId) throw "demo mode can only save the pretend older wallet";
      const holders = devs.filter((d) => (heldBy[d.id] || []).some((h) => h.groupId === groupId));
      const r = { restoration_id: hex(32), groupId, name: oldWallet.name, network: oldWallet.network, threshold: oldWallet.threshold,
        devices: holders.map((d) => ({ id: d.id, name: d.name, share_number: heldBy[d.id].find((h) => h.groupId === groupId).share })) };
      savedRestores.push(r);
      send({ kind: "restore_scan_changed" });
      return r.restoration_id;
    },
    cancel_saved_restore: ({ restorationId }) => { savedRestores = savedRestores.filter((r) => r.restoration_id !== restorationId); send({ kind: "restore_scan_changed" }); return null; },
    finish_saved_restore: ({ restorationId }) => {
      const r = savedRestores.find((x) => x.restoration_id === restorationId);
      if (!r || r.devices.length < r.threshold) throw "not enough matching shares yet";
      savedRestores = savedRestores.filter((x) => x !== r);
      return handlers.restore_wallet({ groupId: r.groupId, saved: r.devices });
    },
    // Plugs in the older wallet's devices one at a time (Delta, then Echo), to show restoring
    // across places. Plugging in Echo unplugs Delta, as if it had stayed at the first place.
    demo_plug_restore_devices: () => {
      if (olderPlugged >= 2) return;
      const i = olderPlugged++;
      if (i === 1) {
        const delta = devs.find((d) => d.name === "Delta");
        if (delta) devs.splice(devs.indexOf(delta), 1);
      }
      const d = device({ name: ["Delta", "Echo"][i], needs_name: false, nonces: 8 });
      heldBy[d.id] = [{ groupId: oldWallet.groupId, name: oldWallet.name, network: oldWallet.network, threshold: oldWallet.threshold, share: i + 1 }];
      devs.push(d);
      emitDevices();
      later(300, () => send({ kind: "restore_scan_changed" }));
    },
    restore_wallet: ({ groupId, saved }) => {
      if (groupId !== oldWallet.groupId) throw "demo mode can only restore the pretend older wallet";
      const holders = saved
        ? saved.map((d) => ({ id: d.id, name: d.name }))
        : devs.filter((d) => (heldBy[d.id] || []).some((h) => h.groupId === groupId));
      if (holders.length < oldWallet.threshold) throw "not enough matching shares yet";
      const keyId = hex(64);
      keys.push({ key_id: keyId, name: oldWallet.name, network: oldWallet.network, threshold: oldWallet.threshold, access_structure_id: hex(64),
        devices: holders.map((d, i) => ({ id: d.id, name: d.name, share_index: i + 1, backup_done: null })) });
      holders.forEach((d) => { heldBy[d.id] = []; });
      send({ kind: "restore_scan_changed" });
      wallets[keyId] = { height: 268431, nextIndex: 7, txs: [
        { txid: hex(64), net_value: 4200000, fee: 141, confirmations: 2210, timestamp: now() - 86400 * 400 },
        { txid: hex(64), net_value: -650000, fee: 180, confirmations: 900, timestamp: now() - 86400 * 120 },
      ] };
      emitKeys();
      return keyId;
    },

    erase_devices: ({ deviceIds }) => {
      deviceIds.forEach((id, i) => later(1500 + i * 900, () => {
        const d = devs.find((d) => d.id === id);
        if (d) { d.name = null; d.nonces = 0; d.ready = false; emitDevices(); later(900, () => { d.ready = true; emitDevices(); }); }
      }));
    },
    erase_device: ({ deviceId }) => {
      send({ kind: "erase", device_id: deviceId, confirmed: false });
      later(1500, () => {
        send({ kind: "erase", device_id: deviceId, confirmed: true });
        const d = devs.find((d) => d.id === deviceId);
        if (d) { d.name = null; d.nonces = 0; d.ready = false; emitDevices(); later(900, () => { d.ready = true; emitDevices(); }); }
      });
    },

    start_keygen: ({ deviceIds, threshold, name, network }) => {
      const code = hex(8);
      const base = { keygen_id: hex(32), threshold, devices: deviceIds, got_shares: [], session_acks: [], all_acks: false, check_code: null, finished: null, aborted: null };
      send({ kind: "keygen", ...base });
      later(500, () => send({ kind: "keygen", ...base, got_shares: deviceIds, check_code: code }));
      deviceIds.forEach((id, i) => later(1100 + i * 500, () => send({ kind: "keygen", ...base, got_shares: deviceIds, check_code: code, session_acks: deviceIds.slice(0, i + 1), all_acks: i === deviceIds.length - 1 })));
      pending = { name, network, threshold, deviceIds };
    },

    delete_wallet: ({ keyId }) => {
      const i = keys.findIndex((k) => k.key_id === keyId);
      if (i >= 0) keys.splice(i, 1);
      delete wallets[keyId];
      emitKeys();
      return null;
    },

    finalize_keygen: () => {
      const p = pending; const keyId = hex(64);
      p.deviceIds.forEach((id) => { const d = devs.find((d) => d.id === id); if (d && previewNames[id]) d.name = previewNames[id]; });
      emitDevices();
      keys.push({
        key_id: keyId, name: p.name, network: p.network, threshold: p.threshold, access_structure_id: hex(64),
        devices: p.deviceIds.map((id, i) => ({ id, name: (devs.find((d) => d.id === id) || {}).name, share_index: i + 1, backup_done: false })),
      });
      // a little test-coin history so the wallet has something to show
      wallets[keyId] = { height: 268431, nextIndex: 0, txs: [
        { txid: hex(64), net_value: 1500000, fee: 141, confirmations: 40, timestamp: now() - 86400 * 3 },
        { txid: hex(64), net_value: -300000, fee: 154, confirmations: 12, timestamp: now() - 86400 },
        { txid: hex(64), net_value: 42000, fee: 141, confirmations: 9, timestamp: now() - 70000 },
        { txid: hex(64), net_value: 18500, fee: 141, confirmations: 6, timestamp: now() - 50000 },
        { txid: hex(64), net_value: 27300, fee: 141, confirmations: 3, timestamp: now() - 20000 },
      ] };
      emitKeys();
      later(4000, () => {
        wallets[keyId].txs.push({ txid: hex(64), net_value: 50000, fee: 141, confirmations: 0, timestamp: null });
        send({ kind: "wallet_changed", key_id: keyId });
      });
      return keyId;
    },

    display_backup: ({ deviceId }) => later(1200, () => send({ kind: "display_backup", device_id: deviceId, confirmed: true, closed: true })),
    check_backup: ({ deviceId }) => later(1500, () => send({ kind: "check_backup", device_id: deviceId, valid: true })),
    mark_address_shared: ({ keyId, index }) => { const w = wallets[keyId]; w.shared = Math.max(w.shared || 0, index + 1); return null; },
    addresses: ({ keyId }) => {
      const k = findKey(keyId); const w = wallets[keyId]; const n = Math.max(w.nextIndex, w.shared || 0);
      return Array.from({ length: n + 1 }, (_, i) => { const a = address(k.network, i + 1); return { index: i, address: a, used: i < 2 && w.txs.length > 0, shared: i < (w.shared || 0), label: labelFor(keyId, "addr", a) }; }).reverse();
    },
    address: ({ keyId, index }) => { const k = findKey(keyId); const a = address(k.network, index + 1); return { index, address: a, used: index < 2 && wallets[keyId].txs.length > 0, qr_svg: qr(a), label: labelFor(keyId, "addr", a) }; },
    descriptor_qr: () => qr("demo descriptor"),
    watch_only_wallets: () => [],
    watch_only_code: ({ keyId }) => ({ code: `icebox-watch1:signet:${hex(130)}:${hex(8)}:${(findKey(keyId) || {}).name || "Demo"}  (demo)`, qr_svg: qr("demo watch-only code") }),
    add_watch_only: () => { throw "Demo mode can't add watch-only wallets: they need a real wallet's code. Exit the demo to add one."; },
    remove_watch_only: () => null,
    open_release: () => { throw "Demo mode doesn't open web pages."; },
    btcpay_scheme: () => `tpubDemo${hex(70)}-[taproot]`,
    mark_backup_complete: ({ keyId, deviceId }) => { const k = findKey(keyId); k.devices.find((d) => d.id === deviceId).backup_done = true; emitKeys(); },
    descriptor: ({ keyId }) => `tr([${hex(8)}/86'/1'/0']tpubDemo${hex(70)}/<0;1>/*)#${hex(8)}  (demo)`,

    wallet: ({ keyId }) => walletView(keyId),
    next_address: ({ keyId }) => {
      const w = wallets[keyId]; const index = Math.max(w.nextIndex, w.shared || 0); w.nextIndex = index + 1; const a = address(findKey(keyId).network, index + 1);
      return { index, address: a, used: false, qr_svg: qr(a), label: labelFor(keyId, "addr", a) };
    },
    verify_address: ({ keyId }) => {
      const k = findKey(keyId);
      later(400, () => send({ kind: "verify_address", target_devices: k.devices.map((d) => d.id), connected_devices: k.devices.map((d) => d.id).filter((id) => devs.some((d) => d.id === id)) }));
    },

    fee_estimates: () => [{ target_blocks: 1, sat_per_vb: 12 }, { target_blocks: 3, sat_per_vb: 8 }, { target_blocks: 6, sat_per_vb: 5 }, { target_blocks: 25, sat_per_vb: 2 }],
    prepare_send: ({ keyId, address: to, amount, feerate }) => {
      const v = walletView(keyId); const fee = Math.round(154 * feerate);
      if (!/^(tb1|bc1|bitcoin:)/i.test((to || "").trim())) throw "that is not a valid bitcoin address";
      const send_ = amount === null ? v.balance - fee : amount;
      if (send_ <= 0 || send_ + fee > v.balance) throw "can't build that payment: insufficient balance";
      pendingSend = { keyId, to: to.trim().replace(/^bitcoin:/i, "").split("?")[0], amount: send_, fee, feerate };
      return { to_self: false, recipient: pendingSend.to, amount: send_, fee, change: amount === null ? null : v.balance - send_ - fee, input_count: 2, feerate };
    },
    start_send: ({ keyId, signerIds }) => {
      if (!pendingSend) throw "prepare the payment first";
      const s = { session_id: hex(64), key_id: keyId, txid: hex(64), fee: pendingSend.fee, feerate: pendingSend.feerate,
        recipients: pendingSend.toSelf ? [] : [{ address: pendingSend.to, amount: pendingSend.amount }], signers: signerIds, got_shares: [], asked: [], signed: false };
      sessions.push(s); pendingSend = null; signingEvent(s); return s.session_id;
    },
    request_device_sign: ({ sessionId, deviceId }) => {
      const s = sessions.find((s) => s.session_id === sessionId);
      s.asked.push(deviceId); signingEvent(s);
      later(1200, () => { s.got_shares.push(deviceId); s.signed = s.got_shares.length === s.signers.length; signingEvent(s); });
    },
    resume_signing: ({ sessionId }) => { const s = sessions.find((s) => s.session_id === sessionId); if (s) { s.asked = []; signingEvent(s); } },
    sessions: ({ keyId }) => sessions.filter((s) => s.key_id === keyId).map((s) => ({ ...s })),
    cancel_sign_session: ({ sessionId }) => { sessions = sessions.filter((s) => s.session_id !== sessionId); },
    broadcast: ({ sessionId }) => {
      const s = sessions.find((s) => s.session_id === sessionId);
      const paid = s.recipients.reduce((n, r) => n + r.amount, 0);
      wallets[s.key_id].txs.push({ txid: s.txid, net_value: -(paid + s.fee), fee: s.fee, confirmations: 0, timestamp: now(), toSelf: s.recipients.length === 0 });
      sessions = sessions.filter((x) => x !== s);
      later(5000, () => { const tx = wallets[s.key_id].txs.find((t) => t.txid === s.txid); if (tx) { tx.confirmations = 1; tx.timestamp = now(); send({ kind: "wallet_changed", key_id: s.key_id }); } });
      return s.txid;
    },
    cancel_protocol: () => { scanning = false; },
    // Coins, worked out roughly from the pretend history: each payment in is a coin; a payment out
    // spends everything and leaves one change coin (a combine leaves one coin too).
    coins: ({ keyId }) => {
      const k = findKey(keyId); let coins = [];
      for (const t of wallets[keyId].txs) {
        if (t.net_value > 0) coins.push({ outpoint: t.txid + ":0", value: t.net_value, address: address(k.network, coins.length + 1), confirmations: t.confirmations, timestamp: t.timestamp });
        else {
          const left = coins.reduce((n, c) => n + c.value, 0) + t.net_value;
          coins = left > 0 ? [{ outpoint: t.txid + ":1", value: left, address: address(k.network, 900 + coins.length), confirmations: t.confirmations, timestamp: t.timestamp, is_change: true }] : [];
        }
      }
      return coins.reverse().map((c) => ({ ...c, label: labelFor(keyId, "output", c.outpoint), tx_label: labelFor(keyId, "tx", c.outpoint.split(":")[0]), address_label: labelFor(keyId, "addr", c.address), spendable: true, is_change: !!c.is_change }));
    },
    prepare_consolidate: ({ keyId, outpoints, feerate }) => {
      const coins = handlers.coins({ keyId }).filter((c) => outpoints.includes(c.outpoint));
      if (coins.length < 2) throw "choose at least two coins to combine";
      const fee = Math.round((58 * coins.length + 54) * feerate); const sum = coins.reduce((n, c) => n + c.value, 0);
      if (sum - fee < 330) throw "can't combine those coins: not enough to pay the fee and leave a usable output";
      pendingSend = { keyId, toSelf: true, to: "", amount: 0, fee, feerate };
      return { to_self: true, recipient: "", amount: sum - fee, fee, change: null, input_count: coins.length, feerate };
    },
    btcpay_watch: ({ keyId }) => btcpayAhead[keyId] || 0,
    set_btcpay_watch: ({ keyId, ahead }) => { btcpayAhead[keyId] = ahead; const w = wallets[keyId]; if (ahead) w.shared = Math.max(w.shared || 0, ahead); return null; },
    price_settings: () => ({ ...priceSettings }),
    set_price_settings: ({ settings }) => (priceSettings = { ...settings }),
    labels: ({ keyId }) => Object.values(labelsOf(keyId)),
    set_label: ({ keyId, kind, reference, label }) => {
      const text = String(label || "").replace(/\s+/g, " ").trim().slice(0, 255);
      if (text) labelsOf(keyId)[kind + " " + reference] = { kind, reference, label: text, spendable: null };
      else delete labelsOf(keyId)[kind + " " + reference];
      return null;
    },
    export_labels: ({ keyId }) => Object.values(labelsOf(keyId)).map((l) => JSON.stringify({ type: l.kind, ref: l.reference, label: l.label })).join("\n") + (Object.keys(labelsOf(keyId)).length ? "\n" : ""),
    import_labels: ({ keyId, text }) => {
      let imported = 0, skipped = 0, unchanged = 0;
      for (const line of String(text).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (!["tx", "addr", "pubkey", "input", "output", "xpub"].includes(r.type) || typeof r.ref !== "string" || typeof r.label !== "string" || !r.label.trim()) { skipped++; continue; }
          if (labelFor(keyId, r.type, r.ref) === r.label.trim()) { unchanged++; continue; }
          handlers.set_label({ keyId, kind: r.type, reference: r.ref, label: r.label }); imported++;
        } catch (_) { skipped++; }
      }
      if (!imported && !unchanged) throw "no labels found; a label file (BIP-329) has one JSON record per line";
      return { imported, unchanged, skipped };
    },
    history_csv: ({ keyId }) => {
      const btc = (s) => (s < 0 ? "-" : "") + (Math.abs(s) / 1e8).toFixed(8);
      const q = (t) => (/[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);
      return "Date (UTC),Transaction ID,Amount (BTC),Fee (BTC),Status,Label\r\n" + walletView(keyId).txs.map((t) =>
        [t.timestamp ? new Date(t.timestamp * 1000).toISOString().replace(/\.\d+Z$/, "Z") : "", t.txid, btc(t.net_value), t.net_value < 0 ? btc(t.fee) : "",
          t.confirmations ? `${t.confirmations} confirmation${t.confirmations === 1 ? "" : "s"}` : "Pending", q(t.label || "")].join(",")).join("\r\n") + "\r\n";
    },
    save_export: () => { throw "Demo mode doesn't save files."; },
    show_file: () => { throw "Demo mode doesn't save files."; },

    electrum_servers: ({ network }) => ({ network, primary: "(demo: no server used)", backup: "(demo: no server used)", default_primary: "(demo: no server used)", default_backup: "(demo: no server used)" }),
    restore_default_electrum: () => null,
    hide_balance: () => hideBalance,
    set_hide_balance: ({ hide }) => { hideBalance = !!hide; },
    read_logs: () => [
      "2026-11-25T10:00:00Z  INFO icebox: Icebox started version=\"(demo)\" os=\"demo\"",
      "2026-11-25T10:00:01Z  INFO icebox_core::service: opening database path=~/demo/frostsnap.sqlite",
      "2026-11-25T10:00:02Z  INFO icebox_core::service: device change (demo devices are simulated, so the real log isn't shown here)",
    ].join("\n"),
    show_log_file: () => { throw "Demo mode has no log file. Exit the demo to see Icebox's real log."; },
    open_help: () => { throw "Demo mode doesn't open web pages."; },
    set_electrum_servers: () => { throw "Electrum settings can't be changed in demo mode"; },
    reconnect: () => {},
  };

  later(300, () => send({ kind: "chain", network: "signet", state: "connected", url: "demo" }));

  return {
    invoke: async (cmd, args) => {
      const handler = handlers[cmd];
      if (!handler) throw `demo mode: "${cmd}" isn't simulated`;
      const result = handler(args || {});
      return result === undefined ? null : result;
    },
  };
};
