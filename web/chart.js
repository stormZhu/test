const minuteOf = stamp => Number(stamp.slice(11, 13)) * 60 + Number(stamp.slice(14, 16));
export const clock = stamp => stamp ? stamp.slice(11, 16) : "—";
const plotMinute = value => value <= 690 ? value - 540 : value >= 750 ? value - 750 + 166 : 158;
const font = '11px "Segoe UI", "Microsoft YaHei", sans-serif';
const formatPrice = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const formatMoney = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const formatVolume = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
const positive = "#258b72";
const negative = "#bf6245";
const equityColor = "#304eaa";
const axisColor = "#56647a";
const gridColor = "#e6ebf3";

function axisTicks(values) {
  if (!values.length) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const margin = (max - min) * .07 || Math.max(.01, Math.abs(max) * .0001);
  const low = min - margin;
  const high = max + margin;
  const spacing = (high - low) / 5;
  const scale = 10 ** Math.floor(Math.log10(spacing));
  const step = [1, 2, 2.5, 5, 10].find(multiplier => multiplier * scale >= spacing) * scale;
  const first = Math.floor(low / step);
  const last = Math.ceil(high / step);
  return Array.from({ length: last - first + 1 }, (_, index) => (first + index) * step);
}

export class MarketChart {
  constructor(canvas, tooltip, onTrade) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.onTrade = onTrade;
    this.context = canvas.getContext("2d");
    this.view = null;
    this.hover = null;
    this.markers = [];
    this.hits = [];
    new ResizeObserver(() => {
      if (this.hover) this.clearHover();
      else this.draw();
    }).observe(canvas);
    canvas.addEventListener("pointermove", event => this.pointer(event));
    canvas.addEventListener("pointerleave", () => this.clearHover());
    canvas.addEventListener("click", event => {
      const marker = this.markerAt(this.coordinates(event));
      if (marker?.trade) this.onTrade(marker.trade.id, true);
      else if (event.pointerType === "touch") this.pointer(event);
    });
  }

  set(view) {
    this.view = view;
    this.hover = null;
    this.tooltip.hidden = true;
    this.canvas.style.cursor = "";
    this.draw();
  }

  coordinates(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  markerAt(point) {
    return this.markers.reduce((best, mark) => {
      const distance = Math.hypot(mark.x - point.x, mark.y - point.y);
      return distance <= (best?.distance ?? 10) ? { ...mark, distance } : best;
    }, null);
  }

  clearHover() {
    if (!this.hover) return;
    this.tooltip.hidden = true;
    this.hover = null;
    this.canvas.style.cursor = "";
    this.draw();
  }

  pointer(event) {
    if (!this.plot) return;
    const point = this.coordinates(event);
    const { left, right, top, bottom } = this.plot;
    const marker = this.markerAt(point);
    const isPrice = this.view.mode === "price";
    const nearest = this.hits.reduce((best, hit) => {
      const distance = Math.abs(hit.x - point.x);
      return distance < (best?.distance ?? (isPrice ? 15 : 8)) ? { ...hit, distance } : best;
    }, null);
    if (!marker && (point.x < left || point.x > right || point.y < top || point.y > bottom || !nearest)) {
      this.clearHover();
      return;
    }
    const hit = marker || nearest;
    if (this.hover?.x !== hit.x || this.hover?.y !== hit.y) {
      this.hover = hit;
      this.draw();
    }
    this.tooltip.textContent = this.tooltipLabel(hit, isPrice);
    this.tooltip.hidden = false;
    const tooltipLeft = point.x + 14 + this.tooltip.offsetWidth <= this.canvas.clientWidth
      ? point.x + 14 : point.x - this.tooltip.offsetWidth - 14;
    const tooltipTop = point.y - this.tooltip.offsetHeight - 12;
    this.tooltip.style.left = Math.max(1, tooltipLeft) + "px";
    this.tooltip.style.top = Math.max(2, Math.min(this.canvas.clientHeight - this.tooltip.offsetHeight - 3, tooltipTop)) + "px";
    this.canvas.style.cursor = marker?.trade ? "pointer" : "crosshair";
  }

  tooltipLabel(hit, isPrice) {
    if (hit.label) {
      const title = hit.trade ? "#" + hit.trade.id + "  " + hit.label : hit.label;
      return title + " · " + clock(hit.at) + "\n成交价 ¥" + formatPrice.format(hit.price);
    }
    if (isPrice) {
      const bar = hit.value;
      return [
        clock(bar.start) + "  5 分钟 K 线",
        "开 " + formatPrice.format(bar.open) + "   高 " + formatPrice.format(bar.high),
        "低 " + formatPrice.format(bar.low) + "   收 " + formatPrice.format(bar.close),
        "成交量 " + Number(bar.volume).toLocaleString("zh-CN") + " 股",
      ].join("\n");
    }
    const initial = Number(this.view.frames[0].equity);
    const equity = Number(hit.value.equity);
    const difference = (equity - initial) / initial * 100;
    return clock(hit.value.at) + "\n账户资金 ¥" + formatMoney.format(equity)
      + "\n较初始 " + (difference > 0 ? "+" : "") + difference.toFixed(2) + "%";
  }

  draw() {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    const pixelsWide = Math.round(width * scale);
    const pixelsHigh = Math.round(height * scale);
    if (this.canvas.width !== pixelsWide || this.canvas.height !== pixelsHigh) {
      this.canvas.width = pixelsWide;
      this.canvas.height = pixelsHigh;
    }
    const ctx = this.context;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = font;
    this.markers = [];
    this.hits = [];
    this.plot = null;
    if (!this.view) {
      this.message(width, height, "运行回测以查看盘中走势");
      return;
    }

    const { mode, candles, frames, trades, signals, gaps, visibleAt, selected } = this.view;
    const isPrice = mode === "price";
    const openSignal = isPrice && signals.findLast(signal =>
      signal.status === "entered" && !trades.some(trade => trade.signal_id === signal.id)
    );
    const values = isPrice
      ? candles.flatMap(bar => [Number(bar.high), Number(bar.low)])
      : frames.map(frame => Number(frame.equity));
    if (isPrice) {
      for (const trade of trades) values.push(Number(trade.entry_price), Number(trade.exit_price));
      if (openSignal) values.push(Number(openSignal.entry_price));
    }
    const ticks = axisTicks(values);
    const low = ticks[0] ?? 0;
    const high = ticks.at(-1) ?? 1;
    const labels = ticks.map(value => formatPrice.format(Number(value.toPrecision(14))));
    const axisWidth = Math.max(44, ...labels.map(label => ctx.measureText(label).width));
    const left = 13;
    const right = Math.max(left + 10, width - axisWidth - 15);
    const top = 26;
    const bottom = height - 26;
    const volumeTop = isPrice ? bottom - 45 : bottom;
    const priceBottom = isPrice ? volumeTop - 9 : bottom;
    const x = value => left + plotMinute(value) / 346 * (right - left);
    const y = value => priceBottom - (Number(value) - low) / (high - low) * (priceBottom - top);
    this.plot = { left, right, top, bottom };

    this.background(x, top, bottom, gaps, visibleAt);
    this.axes({ x, y, top, bottom, left, right, width, ticks, labels, isPrice });
    if (isPrice) {
      this.drawCandles(candles, x, y, volumeTop, this.plot);
      const selectedTrade = trades.find(trade => trade.id === selected);
      for (const trade of trades) {
        if (trade !== selectedTrade) this.drawTrade(trade, x, y, false);
      }
      if (openSignal) {
        this.drawMarker(x(minuteOf(openSignal.resolved_at)), y(openSignal.entry_price),
          openSignal.direction, openSignal.entry_price, openSignal.resolved_at, null, false);
      }
      if (selectedTrade) this.drawTrade(selectedTrade, x, y, true);
    } else {
      this.drawEquity(frames, x, y, this.plot);
    }
    if (this.hover) this.drawCrosshair(this.plot, priceBottom);
    if (!values.length) this.message(width, height, "等待完整的 5 分钟 K 线");
  }

  axes({ x, y, top, bottom, left, right, width, ticks, labels, isPrice }) {
    const ctx = this.context;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = axisColor;
    ctx.fillText(isPrice ? "价格（¥）" : "资金（¥）", left, 12);
    if (x(750) - x(690) > 33) {
      ctx.textAlign = "center";
      ctx.fillText("午休", (x(690) + x(750)) / 2, 12);
    }
    ctx.textAlign = "left";
    ctx.strokeStyle = gridColor;
    for (const [index, value] of ticks.entries()) {
      const line = y(value);
      ctx.beginPath();
      ctx.moveTo(left, line);
      ctx.lineTo(right, line);
      ctx.stroke();
      ctx.fillText(labels[index], right + 7, line);
    }
    ctx.beginPath();
    ctx.moveTo(left, bottom);
    ctx.lineTo(right, bottom);
    ctx.stroke();
    const times = width < 520
      ? [540, 630, 750, 840, 930]
      : [540, 570, 600, 630, 660, 750, 780, 810, 840, 870, 900, 930];
    for (const minute of times) {
      const px = x(minute);
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, bottom + 4);
      ctx.stroke();
      ctx.textAlign = minute === 540 ? "left" : "center";
      const label = String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
      ctx.fillText(label, px, bottom + 14);
    }
    ctx.textAlign = "left";
    ctx.fillText("JST", right + 23, bottom + 14);
  }

  background(x, top, bottom, gaps, visibleAt) {
    const ctx = this.context;
    ctx.fillStyle = "#eef1f6";
    ctx.fillRect(x(690), top, x(750) - x(690), bottom - top);
    ctx.fillStyle = "#f9edd1";
    const last = minuteOf(visibleAt);
    for (const gap of gaps) {
      const start = minuteOf(gap.start);
      const end = Math.min(last, minuteOf(gap.end));
      if (end > start) ctx.fillRect(x(start), top, Math.max(2, x(end) - x(start)), bottom - top);
    }
  }

  drawCandles(candles, x, y, volumeTop, { left, right, bottom }) {
    const ctx = this.context;
    const body = Math.min(10, Math.max(2, (right - left) / 108));
    const maxVolume = Math.max(0, ...candles.map(bar => Number(bar.volume)));
    for (const bar of candles) {
      const px = x(minuteOf(bar.start) + 2.5);
      const opening = y(bar.open);
      const close = y(bar.close);
      const rising = Number(bar.close) >= Number(bar.open);
      ctx.strokeStyle = ctx.fillStyle = rising ? positive : negative;
      ctx.beginPath();
      ctx.moveTo(px, y(bar.high));
      ctx.lineTo(px, y(bar.low));
      ctx.stroke();
      ctx.fillRect(px - body / 2, Math.min(opening, close), body, Math.max(1.5, Math.abs(close - opening)));
      if (maxVolume) {
        const volume = (bottom - volumeTop) * Number(bar.volume) / maxVolume;
        ctx.fillStyle = rising ? "#b7ddd2" : "#eac4b8";
        ctx.fillRect(px - body / 2, bottom - volume, body, volume);
      }
      this.hits.push({ x: px, y: close, value: bar });
    }
    ctx.fillStyle = axisColor;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText("成交量（股）", left + 3, volumeTop - 3);
    if (maxVolume) {
      ctx.fillText(formatVolume.format(maxVolume), right + 7, volumeTop + 6);
      ctx.fillText("0", right + 7, bottom);
    }
  }

  drawTrade(trade, x, y, selected) {
    const ctx = this.context;
    const entryX = x(minuteOf(trade.entry_at));
    const entryY = y(trade.entry_price);
    const exitX = x(minuteOf(trade.exit_at) + (trade.exit_phase === "intrabar" ? .5 : 0));
    const exitY = y(trade.exit_price);
    if (selected) {
      ctx.strokeStyle = "#344b77";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(entryX, entryY);
      ctx.lineTo(exitX, exitY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
    }
    this.drawMarker(entryX, entryY, trade.direction, trade.entry_price, trade.entry_at, trade, selected);
    this.drawMarker(exitX, exitY, 0, trade.exit_price, trade.exit_at, trade, selected);
  }

  drawMarker(x, y, side, price, at, trade, selected) {
    const ctx = this.context;
    const size = selected ? 7 : 5;
    ctx.fillStyle = side === 1 ? "#087654" : side === -1 ? "#ba4d24" : "#344b77";
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    if (side) {
      ctx.moveTo(x, y - side * size);
      ctx.lineTo(x + size, y + side * size);
      ctx.lineTo(x - size, y + side * size);
      ctx.closePath();
    } else {
      ctx.arc(x, y, size - 1, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.stroke();
    ctx.lineWidth = 1;
    const label = side === 1 ? "做多开仓" : side === -1 ? "做空开仓" : "平仓";
    this.markers.push({ x, y, label, price, at, trade });
  }

  drawEquity(frames, x, y, { left, right, top, bottom }) {
    const ctx = this.context;
    const baseline = y(frames[0].equity);
    const sessions = [[], []];
    for (const value of frames) {
      const minute = minuteOf(value.at);
      sessions[Number(minute >= 750)].push({ x: x(minute), y: y(value.equity), value });
    }
    this.hits = sessions.flat();
    const area = ctx.createLinearGradient(0, top, 0, bottom);
    area.addColorStop(0, "#6b88ed38");
    area.addColorStop(1, "#6b88ed06");
    for (const coords of sessions) {
      if (!coords.length) continue;
      const first = coords[0];
      const last = coords.at(-1);
      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      for (const point of coords.slice(1)) ctx.lineTo(point.x, point.y);
      ctx.strokeStyle = equityColor;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.lineTo(last.x, bottom);
      ctx.lineTo(first.x, bottom);
      ctx.closePath();
      ctx.fillStyle = area;
      ctx.fill();
    }
    ctx.strokeStyle = "#6a7892";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(left, baseline);
    ctx.lineTo(right, baseline);
    ctx.stroke();
    ctx.setLineDash([]);
    const latest = this.hits.at(-1);
    ctx.fillStyle = equityColor;
    ctx.strokeStyle = "#fff";
    ctx.beginPath();
    ctx.arc(latest.x, latest.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  drawCrosshair({ left, right, top, bottom }, priceBottom) {
    const ctx = this.context;
    const { x, y } = this.hover;
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "#8491a8";
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    if (y >= top && y <= priceBottom) {
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  message(width, height, message) {
    const ctx = this.context;
    ctx.fillStyle = axisColor;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = '13px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText(message, width / 2, height / 2);
  }
}
