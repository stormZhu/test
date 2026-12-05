import { MarketChart, clock } from "./chart.js";

const byId = id => document.getElementById(id);
const form = byId("strategy");
const dayInput = byId("day");
const playhead = byId("playhead");
const state = {
  file: null, data: null, result: null, replay: false, position: 0, timer: null,
  chartMode: "price", tab: "trades", selected: null, busy: false, dirty: false,
  sort: { trades: null, signals: null },
};
const currency = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const precise = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const chart = new MarketChart(byId("market-chart"), byId("chart-tooltip"), selectTrade);
const legendItems = document.querySelectorAll("[data-chart]");
const reasons = { take_profit: "止盈", stop_loss: "止损", day_close: "收盘平仓" };
const phases = { open: "开盘跳空", intrabar: "分钟内", auction: "收盘价", estimated: "估算收盘价" };
const trendMethods = { regression: "回归斜率", endpoints: "首尾涨跌幅" };
const statuses = {
  neutral: "未超过趋势阈值",
  holding: "已有持仓，继续持有",
  session_end: "已到连续交易时段末",
  pending: "等待下一分钟开盘",
  entered: "已模拟开仓",
  missing_minute: "下一分钟无行情，取消开仓",
  zero_volume: "下一分钟成交量为零，取消开仓",
  insufficient_funds: "可用资金不足，取消开仓",
};
const breakoutReasons = {
  confirmed: "收盘价越过区间和波动缓冲",
  inside: "收盘价仍在历史区间内",
  below_buffer: "收盘价越界，幅度未超过波动缓冲",
};
const side = direction => direction === 1 ? "做多" : direction === -1 ? "做空" : "观望";
const tone = value => Number(value) > 0 ? "up" : Number(value) < 0 ? "down" : "";
const yen = (value, signed = false) => {
  const number = Number(value);
  return (number < 0 ? "−" : (signed && number > 0 ? "+" : "")) + "¥" + currency.format(Math.abs(number));
};
const pct = (value, signed = false) => {
  const number = Number(value);
  return (signed && number > 0 ? "+" : "") + number.toFixed(2) + "%";
};
const setText = (id, text, className) => {
  const element = byId(id);
  element.textContent = text;
  if (className !== undefined) element.className = className;
};

function notice(message = "", error = false) {
  setText("settings-status", message, "settings-status" + (error ? " error" : ""));
}

async function jsonRequest(url, payload) {
  const options = payload ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  } : undefined;
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "请求失败，请重试。");
  return body;
}

function setBusy(value) {
  state.busy = value;
  for (const id of ["file-picker", "sample", "day", "run", "replay"]) byId(id).disabled = value;
  if (!value && !state.data) {
    for (const id of ["day", "run", "replay"]) byId(id).disabled = true;
  }
  form.setAttribute("aria-busy", String(value));
}

async function importFile(loadFile, runSample = false) {
  pause();
  setBusy(true);
  notice("正在检查 CSV…");
  try {
    const file = await loadFile();
    const data = await jsonRequest("/api/inspect", file);
    state.file = file;
    state.data = data;
    dayInput.replaceChildren(...data.days.map(day => new Option(day.date, day.date)));
    setText("filename", file.filename);
    setText("file-meta", data.symbol + " · " + data.rows + " 条分钟行情");
    resetResult();
    updateDayMeta();
    notice("CSV 已载入。");
  } catch (error) {
    notice(error.message, true);
    if (!state.file) setText("filename", "请选择行情 CSV");
    return;
  } finally {
    setBusy(false);
  }
  if (runSample) await run(false);
}

function updateDayMeta() {
  const day = state.data?.days.find(item => item.date === dayInput.value);
  setText("day-meta", day ? clock(day.first) + "–" + clock(day.last) + " JST · " + day.count + " 条" : "");
}

function updateStrategyFields() {
  const isBreakout = form.elements.algorithm.value === "breakout";
  byId("atr-field").hidden = !isBreakout;
  byId("threshold-field").hidden = isBreakout;
  form.elements.atr_buffer.disabled = !isBreakout;
  form.elements.threshold.disabled = isBreakout;
}

function resetResult() {
  pause();
  state.result = null;
  state.replay = false;
  state.selected = null;
  state.dirty = false;
  byId("direction").value = "";
  byId("reason").value = "";
  render();
}

async function run(replay) {
  if (!state.file || state.busy || !form.reportValidity()) return;
  const config = Object.fromEntries(new FormData(form));
  pause();
  setBusy(true);
  notice(replay ? "正在准备逐分钟回放…" : "正在运行回测…");
  try {
    const result = await jsonRequest("/api/backtest", {
      ...state.file, date: dayInput.value, config, mode: replay ? "replay" : "backtest",
    });
    state.result = result;
    state.position = replay ? 0 : result.frames.length;
    state.replay = replay;
    state.selected = null;
    // Inputs can be edited while the request is in flight.
    const current = Object.fromEntries(new FormData(form));
    state.dirty = Object.entries(config).some(([key, value]) => current[key] !== value);
    playhead.max = result.frames.length;
    notice(state.dirty ? "参数已更改，重新运行后生效。" : "");
    render();
  } catch (error) {
    notice(error.message, true);
  } finally {
    setBusy(false);
  }
}

function snapshot() {
  const result = state.result;
  if (!result) return null;
  const frame = result.frames[state.position - 1];
  const visibleAt = frame?.at || result.date + "T09:00+09:00";
  const initial = { at: result.date + "T09:00+09:00", equity: result.config.capital };
  return {
    frame, visibleAt,
    done: state.position === result.frames.length,
    candles: result.candles.slice(0, frame?.candle_count || 0),
    trades: result.trades.slice(0, frame?.trade_count || 0),
    signals: result.signals.slice(0, frame?.signal_count || 0).map(signal => {
      if (signal.known_at && signal.known_at <= visibleAt) return signal;
      return { ...signal, status: "pending", resolved_at: null, entry_price: null };
    }),
    frames: [initial, ...result.frames.slice(0, state.position)],
  };
}

function render() {
  const result = state.result;
  const view = snapshot();
  byId("playback").hidden = !state.replay;
  byId("quality").hidden = !view;
  setText("instrument", result?.symbol || state.data?.symbol || "交易概览");
  setText("report-date", result ? result.date + " · 当日回测" : (dayInput.value || "当日回测"));
  setText("equity-label", view && !view.done ? "当前资金" : "期末资金");
  renderRunState(view?.done);
  if (!view) {
    for (const id of ["net", "return", "equity", "fees", "trade-count", "win-rate", "drawdown"]) setText(id, "—", "");
    renderChart(null);
    renderLedger();
    return;
  }
  const lastTrade = view.trades.at(-1);
  const initial = Number(result.config.capital);
  const net = view.done ? result.metrics.net : (lastTrade?.cumulative || 0);
  const change = view.done ? result.metrics.return_pct : Number(net) / initial * 100;
  const wins = view.done ? result.metrics.wins : view.trades.filter(trade => Number(trade.net) > 0).length;
  setText("net", yen(net, true), tone(net));
  setText("return", pct(change, true) + (view.done ? "" : " · 已实现"), tone(net));
  setText("equity", yen(view.frame?.equity ?? initial));
  setText("fees", "已平仓手续费 " + yen(Number(result.config.fee) * 2 * view.trades.length));
  setText("trade-count", String(view.trades.length));
  setText("win-rate", view.trades.length ? "胜率 " + pct(wins / view.trades.length * 100) : "胜率 —");
  setText("drawdown", pct(view.frame?.drawdown_pct ?? 0));
  if (state.replay) {
    playhead.value = state.position;
    setText("play-time", clock(view.visibleAt));
    byId("step").disabled = view.done;
  }
  renderChart(view);
  renderLedger(view);
}

function renderRunState(done) {
  byId("run-state").dataset.state = !state.result ? "pending" : state.dirty ? "dirty" : "ready";
  setText("run-state", !state.result ? "待运行" : state.dirty ? "参数已变更" : done ? "已结算" : "回放中");
}

function renderChart(view = snapshot()) {
  const isPrice = state.chartMode === "price";
  byId("price-chart").setAttribute("aria-pressed", String(isPrice));
  byId("equity-chart").setAttribute("aria-pressed", String(!isPrice));
  for (const item of legendItems) item.hidden = item.dataset.chart !== state.chartMode;
  setText("chart-heading", isPrice ? "盘中走势" : "资金曲线");
  byId("market-chart").setAttribute("aria-label", isPrice
    ? "盘中 K 线、成交量和模拟成交图。可在交易复盘查看明细。"
    : "按分钟显示账户资金和初始资金基准。");
  const priceMeta = view ? view.candles.length + " 根完整 K 线 · 5 分钟 · JST" : "5 分钟 K 线 · JST";
  setText("chart-meta", isPrice ? priceMeta : "按分钟估值 · 含持仓浮动盈亏 · JST");
  if (!view) {
    setText("chart-position", "");
    chart.set(null);
    return;
  }
  const { gaps, ignored_rows: ignoredRows, close_source: closeSource } = state.result.quality;
  const missing = view.frame?.missing_count || 0;
  const selected = isPrice && view.trades.find(trade => trade.id === state.selected);
  const position = view.frame?.position ? "当前持仓 " + side(view.frame.position) : "当前空仓";
  setText("chart-position", selected
    ? "#" + selected.id + " " + side(selected.direction) + " · 净收益 " + yen(selected.net, true)
    : position);
  setText("quality-summary", missing ? "数据质量 · 缺 " + missing + " 分钟" : "数据质量");
  const ranges = gaps.filter(gap => gap.start < view.visibleAt).map(gap => {
    const end = gap.end < view.visibleAt ? gap.end : view.visibleAt;
    return clock(gap.start) + "–" + clock(end);
  });
  const qualityText = ranges.length ? "缺数据区间（右端时间不含）" + ranges.join("、") + "。" : "当前没有连续交易时段的缺分钟。";
  const closeText = {
    auction: "盘终使用 15:30 收盘价。",
    estimated: "缺少 15:30 收盘价，盘终用当天最后一条连续交易价格估算。",
    unavailable: "没有可用于盘终估算的价格。",
  };
  setText("quality-detail", qualityText + (view.done ? closeText[closeSource]
    + (ignoredRows ? "另有 " + ignoredRows + " 条时段外行情未纳入撮合。" : "") : ""));
  chart.set({ ...view, gaps, selected: state.selected, mode: state.chartMode });
}

function tableRow(cells, columns) {
  const row = document.createElement("tr");
  for (const [index, value] of cells.entries()) {
    const cell = row.insertCell();
    cell.className = columns[index][1] ?? "";
    if (value instanceof Node) cell.append(value);
    else cell.textContent = value;
  }
  return row;
}

function span(text, className) {
  const label = document.createElement("span");
  label.className = className;
  label.textContent = text;
  return label;
}

function directionChip(direction) {
  return span(side(direction), "direction-chip " + tone(direction));
}

function stackedCell(primary, detail) {
  const cell = span(primary, "stacked-cell");
  const secondary = document.createElement("small");
  secondary.textContent = detail;
  cell.append(secondary);
  return cell;
}

function exitLabel(trade) {
  const notes = [reasons[trade.reason]];
  if (trade.ambiguous) notes.push("同分钟双触发");
  if (trade.exit_phase === "estimated") notes.push("估算");
  if (trade.exit_phase === "open") notes.push("跳空");
  return notes.join(" · ");
}

function tradeEvidence(trade) {
  const { config, signals } = state.result;
  const signal = signals[trade.signal_id - 1];
  const price = value => "¥" + precise.format(value);
  let decision;
  if (signal.basis) {
    const { close, upper, lower, buffer } = signal.basis;
    const up = trade.direction === 1;
    const limit = up ? Number(upper) + Number(buffer) : Number(lower) - Number(buffer);
    decision = "前 " + config.lookback + " 根 K 线的区间是 " + price(lower) + "–" + price(upper)
      + "，波动缓冲 " + price(buffer) + "。最新收盘 " + price(close)
      + (up ? " 高于做多门槛 " : " 低于做空门槛 ") + price(limit) + "。";
  } else {
    const change = precise.format(signal.change) + "%";
    const threshold = (trade.direction === 1 ? "+" : "−") + precise.format(config.threshold) + "%";
    decision = trendMethods[config.algorithm] + "根据最近 " + config.lookback + " 根已收盘的 5 分钟 K 线，算出趋势幅度 "
      + change + (trade.direction === 1 ? "，高于做多阈值 " : "，低于做空阈值 ") + threshold + "。";
  }
  const entry = clock(trade.signal_at) + " 发出" + side(trade.direction) + "信号。" + decision
    + "下一根分钟线在 " + clock(trade.entry_at) + " 开盘，开盘价 " + price(trade.entry_market_open)
    + "，模拟成交价 " + price(trade.entry_price) + "。";

  let exit;
  if (trade.reason === "day_close") {
    const action = trade.direction === 1 ? "卖出多仓" : "买回空仓";
    exit = clock(trade.exit_at) + " 到了日终仍有持仓，" + action + "。";
    exit += trade.exit_phase === "estimated"
      ? "缺少当天收盘价，用 " + clock(trade.reference_at) + " 的分钟收盘价 " + price(trade.exit_reference_price) + " 估算。"
      : "以当日收盘价 " + price(trade.exit_reference_price) + " 为成交基准。";
  } else {
    const takeProfit = trade.reason === "take_profit";
    const target = takeProfit ? trade.take_profit_price : trade.stop_loss_price;
    const highTriggers = takeProfit === (trade.direction === 1);
    const name = reasons[trade.reason];
    if (trade.ambiguous) {
      exit = clock(trade.exit_at) + " 这根分钟线最高 " + price(trade.exit_bar.high)
        + "、最低 " + price(trade.exit_bar.low) + "，同时触及止盈价 " + price(trade.take_profit_price)
        + " 和止损价 " + price(trade.stop_loss_price) + "。分钟线无法判断先后，因此以止损价为成交基准。";
    } else if (trade.exit_phase === "open") {
      exit = clock(trade.exit_at) + " 的开盘价 " + price(trade.exit_bar.open) + " 已达到或越过"
        + name + "价 " + price(target) + "，所以以开盘价为成交基准。";
    } else {
      const observed = highTriggers ? trade.exit_bar.high : trade.exit_bar.low;
      exit = clock(trade.exit_at) + " 这根分钟线的" + (highTriggers ? "最高价 " : "最低价 ")
        + price(observed) + " 达到或越过" + name + "价 " + price(target) + "，所以以" + name + "价为成交基准。";
    }
  }
  exit += "模拟成交价 " + price(trade.exit_price) + "。";
  const net = "按模拟成交价计算，" + trade.shares + " 股的毛收益为 " + yen(trade.gross, true)
    + "。扣除双边手续费 " + yen(trade.fees) + " 后，净收益为 " + yen(trade.net, true) + "。";
  return { entry, exit, net };
}

function showTradeEvidence(trade) {
  if (state.timer) pause();
  const evidence = tradeEvidence(trade);
  setText("explanation-title", "第 " + trade.id + " 笔成交 · " + side(trade.direction));
  for (const [key, copy] of Object.entries(evidence)) setText("explanation-" + key, copy);
  byId("trade-explanation").showModal();
}

function tradeRow(trade, columns) {
  const link = document.createElement("button");
  link.type = "button";
  link.className = "row-link";
  link.textContent = "#" + trade.id;
  link.setAttribute("aria-label", "定位第 " + trade.id + " 笔成交");
  link.addEventListener("click", event => {
    event.stopPropagation();
    selectTrade(trade.id, false);
    byId("chart-panel").scrollIntoView({ block: "nearest" });
    byId("chart-heading").focus({ preventScroll: true });
  });
  const evidenceButton = document.createElement("button");
  evidenceButton.type = "button";
  evidenceButton.className = "trade-evidence-button";
  evidenceButton.textContent = "看依据";
  evidenceButton.setAttribute("aria-label", "查看第 " + trade.id + " 笔成交依据");
  evidenceButton.setAttribute("aria-haspopup", "dialog");
  evidenceButton.addEventListener("click", event => {
    event.stopPropagation();
    showTradeEvidence(trade);
  });
  const actions = document.createElement("div");
  actions.className = "trade-row-actions";
  actions.append(link, evidenceButton);
  const reason = trade.exit_phase === "estimated"
    ? stackedCell(exitLabel(trade), "参考 " + clock(trade.reference_at))
    : exitLabel(trade);
  const row = tableRow([
    actions, directionChip(trade.direction), span(yen(trade.net, true), tone(trade.net)),
    stackedCell(clock(trade.entry_at), "¥" + precise.format(trade.entry_price)),
    stackedCell(clock(trade.exit_at), "¥" + precise.format(trade.exit_price)),
    reason, clock(trade.signal_at), precise.format(trade.shares),
    yen(trade.gross, true), yen(trade.fees), yen(trade.cumulative, true),
  ], columns);
  row.className = "trade-row" + (state.selected === trade.id ? " selected" : "");
  row.dataset.tradeId = trade.id;
  row.addEventListener("click", () => selectTrade(trade.id, false));
  return row;
}

function signalRow(signal, columns) {
  const cells = [
    "#" + signal.id, clock(signal.at), directionChip(signal.direction),
    span(pct(signal.change, true), tone(signal.change)),
    signal.status === "neutral" && signal.basis ? breakoutReasons[signal.basis.reason] : statuses[signal.status],
    clock(signal.resolved_at),
  ];
  if (signal.basis) {
    const basis = signal.basis;
    cells.push("收 " + precise.format(basis.close) + " · 区间 " + precise.format(basis.lower) + "–"
      + precise.format(basis.upper) + " · 缓冲 " + precise.format(basis.buffer));
  }
  return tableRow(cells, columns);
}

function filteredRows(view) {
  if (!view) return [];
  const direction = byId("direction").value;
  const reason = byId("reason").value;
  const isTrades = state.tab === "trades";
  const rows = (isTrades ? view.trades : view.signals).filter(row =>
    (!direction || row.direction === Number(direction)) && (!isTrades || !reason || row.reason === reason)
  );
  const sort = state.sort[state.tab];
  if (sort) rows.sort((a, b) => sort.order * (Number(a[sort.key]) - Number(b[sort.key])));
  return rows;
}

const tradeColumns = [
  ["成交"], ["方向"], ["净收益", "numeric net-cell", "net"], ["开仓"], ["平仓"], ["退出原因"],
  ["信号时间"], ["股数", "numeric"], ["毛收益", "numeric"], ["手续费", "numeric"], ["累计净收益", "numeric"],
];
const signalColumns = [
  ["信号"], ["判断时间"], ["方向"], ["趋势幅度", "numeric", "change"], ["处理结果"], ["处理时间"],
];
const breakoutColumns = [
  ...signalColumns.slice(0, 3), ["越界幅度", "numeric", "change"],
  ...signalColumns.slice(4), ["判断依据（日元）"],
];

function renderLedgerHead(columns, layout) {
  const head = byId("table-head");
  if (head.dataset.layout !== layout) {
    const headings = document.createElement("tr");
    for (const [label, className, key] of columns) {
      const heading = document.createElement("th");
      heading.className = className ?? "";
      heading.scope = "col";
      heading.textContent = label;
      if (key) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "sort-button";
        button.textContent = label;
        button.setAttribute("aria-label", "按" + label + "排序");
        const indicator = span("↕", "");
        indicator.setAttribute("aria-hidden", "true");
        button.append(indicator);
        button.addEventListener("click", () => {
          const current = state.sort[state.tab];
          state.sort[state.tab] = current?.key !== key ? { key, order: -1 }
            : current.order === -1 ? { key, order: 1 } : null;
          byId("table-wrap").scrollTop = 0;
          renderLedger();
        });
        heading.replaceChildren(button);
        heading.dataset.sortKey = key;
      }
      headings.append(heading);
    }
    head.replaceChildren(headings);
    head.dataset.layout = layout;
  }
  const sort = state.sort[state.tab];
  for (const heading of head.querySelectorAll("[data-sort-key]")) {
    const order = sort?.key === heading.dataset.sortKey ? sort.order : 0;
    if (order) heading.setAttribute("aria-sort", order === 1 ? "ascending" : "descending");
    else heading.removeAttribute("aria-sort");
    heading.querySelector("span").textContent = order === 1 ? "↑" : order === -1 ? "↓" : "↕";
  }
}

function renderLedger(view = snapshot()) {
  const isTrades = state.tab === "trades";
  const rows = filteredRows(view);
  byId("trades-tab").setAttribute("aria-pressed", String(isTrades));
  byId("signals-tab").setAttribute("aria-pressed", String(!isTrades));
  byId("direction").querySelector('[value="0"]').hidden = isTrades;
  byId("reason").closest(".field-heading").hidden = !isTrades;
  byId("table-wrap").hidden = !rows.length;
  byId("export").disabled = !rows.length;
  setText("export", (isTrades ? "导出成交 CSV" : "导出信号 CSV") + " ↓");
  byId("ledger-empty").hidden = !!rows.length;
  setText("ledger-empty", !view ? "运行回测后，成交会显示在这里。" :
    (isTrades ? "当前没有符合条件的成交。" : "当前没有符合条件的趋势信号。"));
  const total = view ? (isTrades ? view.trades.length : view.signals.length) : 0;
  setText("ledger-meta", view ? "显示 " + rows.length + " / " + total + (isTrades ? " 笔成交" : " 条信号") :
    "查看模拟成交与策略信号");
  const isBreakout = state.result?.config.algorithm === "breakout";
  const columns = isTrades ? tradeColumns : isBreakout ? breakoutColumns : signalColumns;
  renderLedgerHead(columns, isTrades ? "trades" : isBreakout ? "breakout" : "signals");
  const makeRow = isTrades ? tradeRow : signalRow;
  byId("table-body").replaceChildren(...rows.map(row => makeRow(row, columns)));
}

function selectTrade(id, fromChart) {
  state.selected = id;
  const switched = state.tab !== "trades";
  state.tab = "trades";
  state.chartMode = "price";
  if (switched || fromChart) {
    byId("direction").value = "";
    byId("reason").value = "";
    renderLedger();
  }
  for (const row of byId("table-body").querySelectorAll("[data-trade-id]")) {
    row.classList.toggle("selected", Number(row.dataset.tradeId) === id);
  }
  renderChart();
  if (fromChart) {
    const row = byId("table-body").querySelector('[data-trade-id="' + id + '"]');
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    row?.querySelector("button").focus({ preventScroll: true });
  }
}

function exportRows() {
  const isTrades = state.tab === "trades";
  const rows = filteredRows(snapshot());
  if (!rows.length) return;
  const header = isTrades
    ? ["编号", "方向", "信号时间", "开仓时间", "开仓价", "平仓时间", "平仓价", "退出原因", "撮合方式", "估算参考时间",
      "股数", "毛收益_日元", "手续费_日元", "净收益_日元", "累计净收益_日元", "开仓依据", "平仓依据"]
    : ["编号", "判断时间", "方向", "趋势幅度_百分比", "处理结果", "处理时间"];
  if (!isTrades && state.result.config.algorithm === "breakout") {
    header[3] = "越界幅度_百分比";
    header.push("收盘价", "区间下沿", "区间上沿", "平均真实波幅", "波动缓冲", "判断依据");
  }
  const records = rows.map(item => {
    if (isTrades) {
      const { entry, exit } = tradeEvidence(item);
      return [item.id, side(item.direction), item.signal_at, item.entry_at, item.entry_price, item.exit_at,
        item.exit_price, exitLabel(item), phases[item.exit_phase], item.reference_at, item.shares,
        item.gross, item.fees, item.net, item.cumulative, entry, exit];
    }
    const record = [item.id, item.at, side(item.direction), item.change, statuses[item.status], item.resolved_at];
    if (item.basis) {
      const basis = item.basis;
      record.push(basis.close, basis.lower, basis.upper, basis.average_range, basis.buffer, breakoutReasons[basis.reason]);
    }
    return record;
  });
  const csv = [header, ...records].map(values => values.map(value =>
    '"' + String(value ?? "").replaceAll('"', '""') + '"'
  ).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = [state.result.symbol, state.result.date, state.tab].join("-") + ".csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function seek(position) {
  if (!state.replay || !state.result) return;
  state.position = Math.min(state.result.frames.length, Math.max(0, position));
  const visibleTrades = state.result.frames[state.position - 1]?.trade_count || 0;
  if (state.selected > visibleTrades) state.selected = null;
  if (state.position === state.result.frames.length) pause();
  render();
}

function pause() {
  clearInterval(state.timer);
  state.timer = null;
  setText("toggle-play", "播放");
}

function play() {
  if (!state.replay) return;
  if (state.position === state.result.frames.length) seek(0);
  setText("toggle-play", "暂停");
  state.timer = setInterval(() => seek(state.position + 1), 1000 / Number(byId("speed").value));
}

const helpHeadings = document.querySelectorAll(".field-heading");

function positionHelp(heading) {
  const trigger = heading.querySelector(".help-trigger").getBoundingClientRect();
  const tooltip = heading.querySelector(".field-tooltip");
  const { clientWidth, clientHeight } = document.documentElement;
  const padding = 9;
  const gap = 6;
  const maxLeft = clientWidth - tooltip.offsetWidth - padding;
  const maxTop = clientHeight - tooltip.offsetHeight - padding;
  const center = trigger.left + trigger.width / 2;
  const left = Math.max(padding, Math.min(center - tooltip.offsetWidth / 2, maxLeft));
  const aboveTop = trigger.top - gap - tooltip.offsetHeight;
  const belowTop = trigger.bottom + gap;
  const above = aboveTop >= padding || (belowTop > maxTop && trigger.top > clientHeight - trigger.bottom);
  const top = above ? aboveTop : belowTop;
  heading.toggleAttribute("data-offscreen", trigger.bottom <= 0 || trigger.top >= clientHeight);
  tooltip.dataset.side = above ? "above" : "below";
  tooltip.style.left = left + "px";
  tooltip.style.top = Math.max(padding, Math.min(top, maxTop)) + "px";
  tooltip.style.setProperty("--tip-arrow-x", center - left + "px");
}

for (const heading of helpHeadings) {
  const trigger = heading.querySelector(".help-trigger");
  const tooltip = heading.querySelector(".field-tooltip");
  let hideTimer;
  const delayHide = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => heading.removeAttribute("data-hovered"), 220);
  };
  trigger.addEventListener("pointerenter", event => {
    if (event.pointerType === "touch") return;
    clearTimeout(hideTimer);
    for (const other of helpHeadings) {
      if (other !== heading) other.removeAttribute("data-hovered");
    }
    positionHelp(heading);
    heading.removeAttribute("data-dismissed");
    heading.setAttribute("data-hovered", "");
  });
  trigger.addEventListener("pointerleave", delayHide);
  tooltip.addEventListener("pointerenter", () => clearTimeout(hideTimer));
  tooltip.addEventListener("pointerleave", delayHide);
  trigger.addEventListener("focus", () => positionHelp(heading));
  trigger.addEventListener("click", () => {
    positionHelp(heading);
    const pinned = heading.toggleAttribute("data-pinned");
    heading.toggleAttribute("data-dismissed", !pinned);
  });
  trigger.addEventListener("blur", () => {
    heading.removeAttribute("data-pinned");
    heading.removeAttribute("data-dismissed");
  });
}
document.addEventListener("pointerdown", event => {
  for (const heading of helpHeadings) {
    if (!heading.contains(event.target)) {
      heading.removeAttribute("data-pinned");
      heading.removeAttribute("data-hovered");
    }
  }
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  for (const heading of helpHeadings) {
    if (heading.matches(":focus-within, [data-pinned], [data-hovered]")) {
      heading.removeAttribute("data-pinned");
      heading.removeAttribute("data-hovered");
      heading.setAttribute("data-dismissed", "");
    }
  }
});
function positionVisibleHelp() {
  for (const heading of helpHeadings) {
    if (heading.matches("[data-pinned], [data-hovered], :has(.help-trigger:focus-visible)")) positionHelp(heading);
  }
}
window.addEventListener("scroll", positionVisibleHelp, { passive: true });
window.addEventListener("resize", positionVisibleHelp);

form.addEventListener("submit", event => {
  event.preventDefault();
  run(event.submitter?.id === "replay");
});
form.addEventListener("input", event => {
  if (event.target === form.elements.algorithm) updateStrategyFields();
  if (event.target.name && state.result) {
    state.dirty = true;
    renderRunState(false);
    notice("参数已更改，重新运行后生效。");
  }
});
dayInput.addEventListener("change", () => { resetResult(); updateDayMeta(); notice(""); });
byId("file-picker").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  importFile(async () => {
    if (file.size > 10 * 1024 * 1024) throw new Error("CSV 超过 10 MB，请拆分后重试。");
    const bytes = await file.arrayBuffer();
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("CSV 不是有效的 UTF-8 文件，请转换编码后重试。");
    }
    return { filename: file.name, content };
  });
});
byId("sample").addEventListener("click", () => importFile(() => jsonRequest("/api/sample"), true));
for (const [id, mode] of [["price-chart", "price"], ["equity-chart", "equity"]]) {
  byId(id).addEventListener("click", () => { state.chartMode = mode; renderChart(); });
}
for (const [id, tab] of [["trades-tab", "trades"], ["signals-tab", "signals"]]) {
  byId(id).addEventListener("click", () => {
    if (tab === "trades" && byId("direction").value === "0") byId("direction").value = "";
    state.tab = tab;
    renderLedger();
  });
}
for (const id of ["direction", "reason"]) byId(id).addEventListener("change", () => renderLedger());
byId("export").addEventListener("click", exportRows);
byId("toggle-play").addEventListener("click", () => state.timer ? pause() : play());
byId("step").addEventListener("click", () => { pause(); seek(state.position + 1); });
byId("speed").addEventListener("change", () => { if (state.timer) { pause(); play(); } });
playhead.addEventListener("input", () => { pause(); seek(Number(playhead.value)); });
updateStrategyFields();
importFile(() => jsonRequest("/api/sample"), true);
