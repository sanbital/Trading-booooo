import { decideExit, entryBookRejection, floorToStep, POLICY, sizeEntry } from "./risk.mjs";
import { FIVE_MINUTES_MS } from "./models.mjs";

const FUTURES = "binance_futures";
const SPOT = "upbit";
const COOLDOWN = 45 * 60_000;
const SIGNAL_LIFETIME = 85_000;
const QUOTE_MAX_AGE = 15_000;
const ENTRY_FLOW_WINDOW_MS = 10_000;
const ENTRY_FLOW_LAG_MS = 1_500;
const RECEIPT_LIMIT = 250;
const TERMINAL = new Set(["FILLED", "CANCELED", "PARTIALLY_FILLED_CANCELED", "REJECTED", "EXPIRED"]);

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function nearOrBelow(value, cap) {
  return value <= cap + 8 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(cap));
}

function signalIsCurrent(candidate, now) {
  return Number.isSafeInteger(candidate.closeMs) && candidate.closeMs > 0 &&
    candidate.closeMs <= now && now - candidate.closeMs <= SIGNAL_LIFETIME &&
    Number.isSafeInteger(candidate.expiresAtMs) && candidate.expiresAtMs > now;
}

const UPBIT_MARKET = /^KRW-[A-Z0-9]{1,24}$/;
const FUTURES_SYMBOL = /^[A-Z0-9]{1,24}USDT$/;

function candidateIsValid(candidate) {
  if (!candidate || !/^[\p{L}\p{N}_]{1,32}$/u.test(candidate.asset ?? "") ||
    !Number.isFinite(candidate.score) || !positive(candidate.referenceAsk) ||
      !positive(candidate.details?.flow?.high) || !positive(candidate.details?.flow?.close) ||
      !positive(candidate.details?.flow?.breakoutLevel) || candidate.details.flow.close <= candidate.details.flow.breakoutLevel ||
    (candidate.upbitMarket != null && !UPBIT_MARKET.test(candidate.upbitMarket)) ||
    (candidate.futuresSymbol != null && !FUTURES_SYMBOL.test(candidate.futuresSymbol))) return false;
  if (candidate.venue === SPOT) {
    return UPBIT_MARKET.test(candidate.symbol) &&
      (candidate.upbitMarket == null || candidate.upbitMarket === candidate.symbol);
  }
  return candidate.venue === FUTURES && FUTURES_SYMBOL.test(candidate.symbol) &&
    (candidate.futuresSymbol == null || candidate.futuresSymbol === candidate.symbol);
}

function quoteIsCurrent(quote, now) {
  const timestamp = quote?.observedAtMs ?? quote?.timestamp;
  return Number.isFinite(timestamp) && now - timestamp >= -1_000 && now - timestamp <= QUOTE_MAX_AGE &&
    positive(quote.ask) && positive(quote.bid) && quote.bid < quote.ask;
}

function hasExposure(portfolio, symbol) {
  const declared = portfolio.activeSymbols;
  return (declared instanceof Set && declared.has(symbol)) ||
    (Array.isArray(declared) && declared.includes(symbol)) ||
    Boolean(portfolio.positions?.some((row) => row.symbol === symbol && positive(row.quantity)));
}

function nativeFuturesAbsence(portfolio, symbol, now) {
  const observation = portfolio?.observation;
  const observedAtMs = observation?.received_at_ms;
  if (observation?.source !== "BINANCE_ACCOUNT_REST" || typeof observation.id !== "string" ||
    !Number.isSafeInteger(observedAtMs) || now - observedAtMs < -1000 || now - observedAtMs > QUOTE_MAX_AGE ||
    !Array.isArray(portfolio.positions) || hasExposure(portfolio, symbol)) return null;
  return observation.id;
}

function isSubWonSpotFill(venue, quantity, price) {
  return venue === SPOT && positive(quantity) && positive(price) && quantity * price < 1;
}

function canClose(portfolio, position, quantity) {
  // The production adapter supplies exchange positions. Active-symbol summaries
  // still guard against a missing position when used by another adapter.
  if (!Array.isArray(portfolio.positions)) {
    return !portfolio.activeSymbols || hasExposure(portfolio, position.symbol);
  }
  const native = portfolio.positions.find((row) => row.symbol === position.symbol && row.side === "LONG");
  return Boolean(native && positive(native.quantity) &&
    nearOrBelow(position.remainingQty, native.quantity) &&
    nearOrBelow(quantity, native.available ?? native.quantity));
}

function terminalEvidence(response, pending) {
  if (response?.terminal !== true || !TERMINAL.has(response.status) ||
    (response.clientId != null && response.clientId !== pending.clientId) ||
    !Number.isFinite(response.filledQty) || response.filledQty < 0 ||
    response.authoritative === false || response.reconciliationPending === true) return false;
  if (response.status === "FILLED" && !(response.filledQty > 0)) return false;
  if (response.filledQty === 0) return true;
  return positive(response.averagePrice) && response.orderId != null &&
    (pending.venue === SPOT && pending.side === "BUY" && pending.quoteAmount != null ||
      nearOrBelow(response.filledQty, pending.quantity));
}

function newClientId() {
  return "tb-surge-" + crypto.randomUUID().replaceAll("-", "").slice(0, 27);
}

export async function runLocked({
  state, persist, venue, candidates, clock = Date.now, allowOrders,
}) {
  if (!state || !Array.isArray(state.positions) || !state.cooldown || !Array.isArray(state.receipts) ||
    typeof persist !== "function" || typeof allowOrders !== "function" ||
    !(candidates === null || Array.isArray(candidates))) throw new Error("INVALID_SURGE_ENGINE_INPUT");

  const result = { entries: [], exits: [], skipped: [], errors: [], pending: 0 };

  async function settle(position, response) {
    const intent = position.pending;
    if (!terminalEvidence(response, intent)) return false;
    const now = clock();
    const filledQty = response.filledQty;
    const dust = intent.side === "BUY" && isSubWonSpotFill(intent.venue, filledQty, response.averagePrice);
    const receipt = {
      asset: position.asset, venue: intent.venue, symbol: intent.symbol,
      side: intent.side, reason: intent.reason, clientId: intent.clientId,
      status: response.status, filledQty, averagePrice: response.averagePrice, orderId: response.orderId,
      settledAtMs: now,
      ...(dust ? { dust: true } : {}),
    };
    state.receipts.push(receipt);
    if (state.receipts.length > RECEIPT_LIMIT) state.receipts.splice(0, state.receipts.length - RECEIPT_LIMIT);
    position.pending = null;

    if (intent.side === "BUY") {
      state.cooldown[position.asset] = now + COOLDOWN;
      if (filledQty > 0 && !dust) {
        Object.assign(position, {
          entryPrice: response.averagePrice, highBid: response.averagePrice,
          initialQty: filledQty, remainingQty: filledQty, tp1FilledQty: 0, openedAtMs: now,
          holdUntilMs: now + POLICY.maxHoldMs[position.venue],
        });
      } else {
        state.positions.splice(state.positions.indexOf(position), 1);
      }
      result.entries.push(receipt);
    } else {
      const residual = Math.max(0, position.remainingQty - filledQty);
      position.remainingQty = nearOrBelow(position.remainingQty, filledQty) ? 0 : residual;
      if (intent.reason === "TP1") position.tp1FilledQty += filledQty;
      if (position.remainingQty === 0) {
        state.cooldown[position.asset] = now + COOLDOWN;
        state.positions.splice(state.positions.indexOf(position), 1);
      }
      result.exits.push(receipt);
    }
    await persist(state);
    return true;
  }

  async function reconcile(position) {
    const intent = position.pending;
    let response;
    try {
      response = await venue.lookup(intent);
    } catch (error) {
      result.errors.push({ asset: position.asset, stage: "LOOKUP", code: error.code ?? "LOOKUP_UNCONFIRMED" });
      return;
    }
    if (await settle(position, response)) return;
    // A rejected sub-won market sell may never receive an exchange order ID.
    if (response?.status === "NOT_FOUND" && intent.side === "SELL" &&
      isSubWonSpotFill(intent.venue, intent.quantity, intent.referencePrice) &&
      isSubWonSpotFill(position.venue, position.initialQty, position.entryPrice) &&
      clock() - intent.plannedAtMs >= 120_000) {
      state.positions.splice(state.positions.indexOf(position), 1);
      await persist(state);
      result.skipped.push({ asset: position.asset, reason: "SUB_WON_ORDER_NOT_FOUND" });
    }
  }

  async function clearUnsubmitted(position, removePosition) {
    if (removePosition) state.positions.splice(state.positions.indexOf(position), 1);
    else position.pending = null;
    await persist(state);
  }

  async function dispatch(position, order, stillCurrent) {
    position.pending = { ...order, clientId: newClientId(), plannedAtMs: clock() };
    await persist(state);

    let permitted;
    try {
      permitted = await allowOrders();
    } catch (error) {
      await clearUnsubmitted(position, order.side === "BUY");
      throw error;
    }
    if (permitted !== true) {
      await clearUnsubmitted(position, order.side === "BUY");
      throw new Error("SURGE_ORDERS_DISABLED");
    }
    if (!stillCurrent()) {
      await clearUnsubmitted(position, order.side === "BUY");
      result.skipped.push({ asset: position.asset, reason: "STALE_AT_DISPATCH" });
      return;
    }
    let response;
    try {
      response = await venue.order({ ...position.pending, confirmCurrent: stillCurrent });
    } catch (error) {
      if (error.code !== "SURGE_ORDER_CLAIM_DENIED" && error.exchangeSubmissionAttempted === false &&
        error.submissionPhase === "PRE_SEND") {
        await settle(position, { status: "REJECTED", terminal: true, filledQty: 0, averagePrice: null, orderId: null });
      }
      result.errors.push({ asset: position.asset, stage: "SUBMIT", code: error.code ?? "SUBMISSION_UNCONFIRMED" });
      return;
    }
    await settle(position, response);
  }

  const dustPositions = state.positions.filter((position) => !position.pending &&
    isSubWonSpotFill(position.venue, position.initialQty, position.entryPrice));
  for (const position of dustPositions) {
    state.positions.splice(state.positions.indexOf(position), 1);
    result.skipped.push({ asset: position.asset, reason: "SUB_WON_RESIDUAL" });
  }
  if (dustPositions.length) await persist(state);

  const previouslyPending = new Set();
  for (const position of [...state.positions]) {
    if (!position.pending) continue;
    previouslyPending.add(position.asset);
    await reconcile(position);
  }

  if (candidates === null) {
    for (const position of [...state.positions]) {
      if (previouslyPending.has(position.asset)) continue;
      let quote;
      try {
        quote = await venue.market({ venue: position.venue, symbol: position.symbol });
      } catch (error) {
        result.errors.push({ asset: position.asset, stage: "EXIT_QUOTE", code: error.code ?? "QUOTE_UNAVAILABLE" });
        continue;
      }
      if (!quoteIsCurrent(quote, clock())) {
        result.skipped.push({ asset: position.asset, reason: "STALE_EXIT_QUOTE" });
        continue;
      }
      const exitInput = { ...position, bid: quote.bid, quantityStep: quote.quantityStep, nowMs: clock() };
      let decision = decideExit(exitInput);
      const closeMs = Math.floor((clock() - 2800) / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
      if (!decision.reason && positive(position.breakoutLevel) && quote.bid < position.breakoutLevel &&
        Number.isSafeInteger(position.openedAtMs) && closeMs - FIVE_MINUTES_MS >= position.openedAtMs) {
        try {
          const confirmedClose = await venue.closedFiveMinutePrice({ venue: position.venue, symbol: position.symbol, closeMs });
          decision = decideExit({ ...exitInput, confirmedClose });
        } catch (error) {
          result.errors.push({ asset: position.asset, stage: "EXIT_BREAKOUT", code: error.code ?? "EXIT_CANDLE_UNAVAILABLE" });
        }
      }
      if (decision.highBid !== position.highBid) {
        position.highBid = decision.highBid;
        await persist(state);
      }
      if (!decision.reason) continue;

      let portfolio;
      try {
        portfolio = await venue.portfolio(position.venue);
      } catch (error) {
        result.errors.push({ asset: position.asset, stage: "EXIT_EXPOSURE", code: error.code ?? "PORTFOLIO_UNAVAILABLE" });
        continue;
      }
      const absent = position.venue === FUTURES ? nativeFuturesAbsence(portfolio, position.symbol, clock()) : null;
      if (absent) {
        // A second independent read prevents a stale mirror from freeing a live slot.
        const confirmed = await venue.portfolio(position.venue).catch(() => null);
        const absence = nativeFuturesAbsence(confirmed, position.symbol, clock());
        if (absence && absence !== absent) {
          state.positions.splice(state.positions.indexOf(position), 1);
          await persist(state);
          result.skipped.push({ asset: position.asset, reason: "NO_NATIVE_POSITION_RECONCILED" });
          continue;
        }
      }
      if (!canClose(portfolio, position, decision.quantity) || !quoteIsCurrent(quote, clock())) {
        result.skipped.push({ asset: position.asset, reason: "EXIT_EXPOSURE_OR_QUOTE_UNVERIFIED" });
        continue;
      }
      await dispatch(position, {
        venue: position.venue, symbol: position.symbol, side: "SELL", quantity: decision.quantity,
        referencePrice: quote.bid, reason: decision.reason,
      }, () => quoteIsCurrent(quote, clock()));
    }
  } else {
    const ranked = candidates.filter(candidateIsValid).sort((a, b) => b.score - a.score || a.asset.localeCompare(b.asset));
    const exposureHints = new Map();
    for (const candidate of ranked) {
      const { asset, venue: route, symbol } = candidate;
      if (state.positions.filter((position) => position.venue === route).length >= POLICY.maxSlotsPerVenue) {
        result.skipped.push({ asset, venue: route, reason: "VENUE_SLOTS_FULL" });
        continue;
      }
      const oppositeVenue = route === SPOT ? FUTURES : SPOT;
      const oppositeSymbol = route === SPOT ? candidate.futuresSymbol : candidate.upbitMarket;
      const nowBeforeReads = clock();
      if (!signalIsCurrent(candidate, nowBeforeReads)) continue;
      if ((state.cooldown[asset] ?? 0) > nowBeforeReads) {
        result.skipped.push({ asset, reason: "ASSET_COOLDOWN" });
        continue;
      }
      if (state.positions.some((position) => position.asset === asset ||
          (position.venue === route && position.symbol === symbol) ||
          (position.venue === oppositeVenue && position.symbol === oppositeSymbol))) continue;

      if (oppositeSymbol && !exposureHints.has(oppositeVenue)) {
        exposureHints.set(oppositeVenue, null);
        // A verified external holding can disqualify the same asset. The optional
        // account read never holds up an otherwise independent market signal.
        void (async () => {
          try {
            const observed = await venue.portfolio(oppositeVenue);
            if (observed && exposureHints.get(oppositeVenue) === null) exposureHints.set(oppositeVenue, observed);
          } catch {
            // The selected venue and the shared reservation still guard admission.
          }
        })();
      }
      let portfolio;
      let quote;
      try {
        [portfolio, quote] = await Promise.all([venue.portfolio(route), venue.market({ venue: route, symbol })]);
        if (!portfolio) throw new Error("PORTFOLIO_UNAVAILABLE");
      } catch (error) {
        result.errors.push({ asset, stage: "ENTRY_EVIDENCE", code: error.code ?? "EVIDENCE_UNAVAILABLE" });
        continue;
      }
      exposureHints.set(route, portfolio);
      const hasOppositeExposure = () => {
        const opposite = oppositeSymbol ? exposureHints.get(oppositeVenue) : null;
        return opposite != null && hasExposure(opposite, oppositeSymbol);
      };
      if (hasExposure(portfolio, symbol) || hasOppositeExposure()) {
        result.skipped.push({ asset, reason: "EXISTING_ASSET_EXPOSURE" });
        continue;
      }
      const now = clock();
      if (!signalIsCurrent(candidate, now) || !quoteIsCurrent(quote, now)) {
        result.skipped.push({ asset: candidate.asset, reason: "STALE_ENTRY_EVIDENCE" });
        continue;
      }
      if (!nearOrBelow(quote.ask, candidate.referenceAsk)) {
        result.skipped.push({ asset, reason: "ENTRY_ASK_MOVED_ABOVE_SIGNAL" });
        continue;
      }
      const flow = candidate.details.flow;
      const bookRejection = entryBookRejection(route, quote, flow);
      if (bookRejection) {
        result.skipped.push({ asset, reason: bookRejection, bid: quote.bid, ask: quote.ask,
          high: flow.high, close: flow.close });
        continue;
      }
      if (nearOrBelow(flow.breakoutLevel, quote.ask * (1 - POLICY.hardStopPct))) {
        result.skipped.push({ asset, reason: "ENTRY_BREAKOUT_BEYOND_HARD_STOP" });
        continue;
      }
      const size = sizeEntry({ ...portfolio, ...quote, venue: route });
      if (!size) {
        result.skipped.push({ asset: candidate.asset, reason: "ENTRY_SIZE_UNAVAILABLE" });
        continue;
      }
      if (!Number.isFinite(quote.askSize) || quote.askSize < 0) {
        result.skipped.push({ asset, reason: "ENTRY_ASK_SIZE_UNVERIFIED" });
        continue;
      }
      const executableQty = floorToStep(Math.min(quote.askSize, size.quantity), quote.quantityStep);
      if (!positive(executableQty) || !nearOrBelow(quote.minQuantity ?? 0, executableQty) ||
        !nearOrBelow(quote.minNotional ?? 0, executableQty * quote.ask)) {
        result.skipped.push({ asset, reason: "ENTRY_EXECUTABLE_SIZE_BELOW_MINIMUM" });
        continue;
      }
      let flowCheckedAt = 0;
      if (nearOrBelow(quote.ask, flow.close * (1 - POLICY.maxEntrySpreadPct))) {
        const toMs = clock() - ENTRY_FLOW_LAG_MS;
        const fromMs = Math.max(candidate.closeMs, toMs - ENTRY_FLOW_WINDOW_MS);
        let share;
        try {
          share = await venue.entryBuyShare({ venue: route, symbol, fromMs, toMs });
        } catch {
          share = null;
        }
        if (!Number.isFinite(share) || share < 0 || share > 1) {
          result.skipped.push({ asset, reason: "ENTRY_POST_SIGNAL_FLOW_UNVERIFIED" });
          continue;
        }
        if (share < 0.25) {
          result.skipped.push({ asset, reason: "ENTRY_POST_SIGNAL_SELL_PRESSURE", buyShare: share });
          continue;
        }
        flowCheckedAt = toMs;
      }
      const position = {
        asset: candidate.asset, venue: route, symbol, signalCloseMs: candidate.closeMs, leverage: size.leverage,
        breakoutLevel: flow.breakoutLevel,
        entryPrice: null, highBid: null, initialQty: 0, remainingQty: 0, tp1FilledQty: 0, pending: null,
      };
      state.positions.push(position);
      await dispatch(position, {
        venue: route, symbol, side: "BUY", quantity: size.quantity,
        referencePrice: quote.ask, reason: "INDEPENDENT_SURGE",
      }, () => signalIsCurrent(candidate, clock()) && quoteIsCurrent(quote, clock()) &&
        (!flowCheckedAt || clock() - flowCheckedAt <= ENTRY_FLOW_WINDOW_MS) && !hasOppositeExposure());
    }
  }

  result.pending = state.positions.filter((position) => position.pending).length;
  return result;
}
