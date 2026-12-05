const minuteOf = stamp => Number(stamp.slice(11, 13)) * 60 + Number(stamp.slice(14, 16));
export const clock = stamp => stamp ? stamp.slice(11, 16) : "—";
const plotMinute = value => value <= 690 ? value - 540 : value >= 750 ? value - 750 + 166 : 158;
const formatAxis = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const formatPrice = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });

export class MarketChart {
  constructor(canvas, tooltip, onTrade) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.onTrade = onTrade;
    this.context = canvas.getContext("2d");
    this.view = null;
    this.hover = null;
    this.markers = [];
    this.candleHits = [];
    this.frameHits = [];
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener("pointermove", event => this.pointer(event));
    canvas.addEventListener("pointerleave", () => this.clearHover());
    canvas.addEventListener("click", event => {
      const result = this.markerAt(this.coordinates(event));
      if (result?.trade) this.onTrade(result.trade.id, true);
    });
  }

  set(view) {
    this.view = view;
    this.hover = null;
    this.tooltip.hidden = true;
    this.draw();
  }

  coordinates(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  markerAt(point) {
    return this.markers.reduce((best, mark) => {
      const distance = Math.hypot(mark.x - point.x, mark.y - point.y);
      return distance < (best?.distance ?? 11) ? { ...mark, distance } : best;
    }, null);
  }

  clearHover() {
    this.tooltip.hidden = true;
    this.hover = null;
    this.canvas.style.cursor = "default";
    this.draw();
  }

  pointer(event) {
    if (!this.view) return;
    const point = this.coordinates(event);
    const marker = this.markerAt(point);
    const isPrice = this.view.mode === "price";
    const hits = isPrice ? this.candleHits : this.frameHits;
    const nearest = hits.reduce((best, hit) => {
      const distance = Math.abs(hit.x - point.x);
      return distance < (best?.distance ?? (isPrice ? 15 : 8)) ? { ...hit, distance } : best;
    }, null);
    if (point.y < 6 || point.y > this.canvas.clientHeight - 24 || (!marker && !nearest)) {
      this.clearHover();
      return;
    }
    let label;
    if (marker) {
      label = [marker.label, clock(marker.at), "¥" + formatPrice.format(marker.price)].join("\n");
    } else if (isPrice) {
      const bar = nearest.value;
      label = [
        clock(bar.start) + "  5 分钟 K 线",
        "开 " + formatPrice.format(bar.open) + "    高 " + formatPrice.format(bar.high),
        "低 " + formatPrice.format(bar.low) + "    收 " + formatPrice.format(bar.close),
        "成交量 " + Number(bar.volume).toLocaleString("zh-CN"),
      ].join("\n");
    } else {
      label = clock(nearest.value.at) + "\n资金 ¥" + formatPrice.format(nearest.value.equity);
    }
    this.hover = marker || nearest;
    this.tooltip.textContent = label;
    this.tooltip.hidden = false;
    this.tooltip.style.top = Math.max(3, Math.min(this.canvas.clientHeight - this.tooltip.offsetHeight - 10, point.y - 70)) + "px";
    this.tooltip.style.left = Math.max(1, Math.min(this.canvas.clientWidth - this.tooltip.offsetWidth - 2, point.x + 13)) + "px";
    this.canvas.style.cursor = marker?.trade ? "pointer" : "crosshair";
    this.draw();
  }

  draw() {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * scale);
    this.canvas.height = Math.round(height * scale);
    const ctx = this.context;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.font = '11px "Segoe UI", "Microsoft YaHei", sans-serif';
    this.markers = [];
    this.frameHits = [];
    this.candleHits = [];
    if (!this.view) {
      this.message(width, height, "运行回测以查看盘中走势");
      return;
    }
    const { mode, candles, frames, trades, signals, gaps, visibleAt, selected } = this.view;
    const isPrice = mode === "price";
    const values = isPrice
      ? candles.flatMap(bar => [Number(bar.high), Number(bar.low)])
      : frames.map(frame => Number(frame.equity));
    if (isPrice) {
      for (const trade of trades) values.push(Number(trade.entry_price), Number(trade.exit_price));
    }
    const openSignal = signals.findLast(signal =>
      signal.status === "entered" && !trades.some(trade => trade.signal_id === signal.id)
    );
    if (isPrice && openSignal) values.push(Number(openSignal.entry_price));
    let low = values.length ? Math.min(...values) : 0;
    let high = values.length ? Math.max(...values) : 1;
    const pad = (high - low) * .09 || Math.max(0.01, high * .0001);
    low -= pad;
    high += pad;
    const left = 13;
    const right = Math.max(left + 10, width - Math.max(57, ctx.measureText(formatAxis.format(high)).width + 12));
    const top = 12;
    const bottom = height - 26;
    const x = value => left + (plotMinute(value) / 346) * (right - left);
    const y = value => bottom - (Number(value) - low) / (high - low) * (bottom - top);
    const last = visibleAt ? minuteOf(visibleAt) : 540;
    this.axes({ x, top, bottom, left, right, low, high, width, values });
    ctx.save();
    ctx.beginPath();
    ctx.rect(left - 1, top - 1, right - left + 2, bottom - top + 2);
    ctx.clip();
    this.background({ x, top, bottom, gaps, last });
    if (isPrice) {
      this.drawCandles(candles, x, y, right - left);
      for (const trade of trades) {
        this.drawTrade(trade, x, y, trade.id === selected);
      }
      if (openSignal) {
        this.drawMarker(x(minuteOf(openSignal.resolved_at)), y(openSignal.entry_price),
          openSignal.direction, openSignal.entry_price, openSignal.resolved_at, null, false);
      }
    } else {
      this.drawEquity(frames, x, y, bottom, top);
    }
    if (this.hover) {
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "#7c9489";
      ctx.beginPath();
      ctx.moveTo(this.hover.x, top);
      ctx.lineTo(this.hover.x, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
    if (!values.length) this.message(width, height, isPrice ? "等待完整的 5 分钟 K 线" : "等待回放");
  }

  axes({ x, top, bottom, left, right, low, high, width, values }) {
    const ctx = this.context;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i < 5; i += 1) {
      const line = top + (bottom - top) * i / 4;
      ctx.strokeStyle = "#e5ede6";
      ctx.beginPath();
      ctx.moveTo(left, line);
      ctx.lineTo(right, line);
      ctx.stroke();
      ctx.fillStyle = "#596e64";
      if (values.length) ctx.fillText(formatAxis.format(high - (high - low) * i / 4), right + 6, line);
    }
    const ticks = width < 500
      ? [[540, "09:00"], [630, "10:30"], [750, "12:30"], [840, "14:00"], [930, "15:30"]]
      : [[540, "09:00"], [600, "10:00"], [660, "11:00"], [750, "12:30"], [810, "13:30"], [870, "14:30"], [930, "15:30"]];
    for (const [minute, label] of ticks) {
      const px = x(minute);
      ctx.strokeStyle = "#e9efea";
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, bottom + 4);
      ctx.stroke();
      ctx.textAlign = minute === 540 ? "left" : "center";
      ctx.fillStyle = "#596e64";
      ctx.fillText(label, px, bottom + 14);
    }
  }

  background({ x, top, bottom, gaps, last }) {
    const ctx = this.context;
    ctx.fillStyle = "#f1f5f1";
    ctx.fillRect(x(690), top, x(750) - x(690), bottom - top);
    if (x(750) - x(690) > 27) {
      ctx.fillStyle = "#698074";
      ctx.textAlign = "center";
      ctx.fillText("午休", (x(690) + x(750)) / 2, top + 12);
    }
    ctx.fillStyle = "#f9edd1a6";
    for (const gap of gaps) {
      const start = minuteOf(gap.start);
      const end = Math.min(last, minuteOf(gap.end));
      if (end > start) ctx.fillRect(x(start), top, Math.max(2, x(end) - x(start)), bottom - top);
    }
  }

  drawCandles(candles, x, y, plotWidth) {
    const ctx = this.context;
    const body = Math.min(10, Math.max(2, plotWidth / 87));
    for (const bar of candles) {
      const px = x(minuteOf(bar.start) + 2.5);
      const opening = y(bar.open);
      const close = y(bar.close);
      const positive = Number(bar.close) >= Number(bar.open);
      ctx.strokeStyle = positive ? "#2c8e72" : "#be6747";
      ctx.fillStyle = positive ? "#68b99f" : "#d28b6e";
      ctx.beginPath();
      ctx.moveTo(px, y(bar.high));
      ctx.lineTo(px, y(bar.low));
      ctx.stroke();
      ctx.fillRect(px - body / 2, Math.min(opening, close), body, Math.max(1.5, Math.abs(close - opening)));
      this.candleHits.push({ x: px, value: bar });
    }
  }

  drawTrade(trade, x, y, selected) {
    const ctx = this.context;
    const entryX = x(minuteOf(trade.entry_at));
    const entryY = y(trade.entry_price);
    const exitX = x(minuteOf(trade.exit_at) + (trade.exit_phase === "intrabar" ? .5 : 0));
    const exitY = y(trade.exit_price);
    if (selected) {
      ctx.strokeStyle = "#394964";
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
    const size = selected ? 6 : 4.5;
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

  drawEquity(frames, x, y, bottom, top) {
    if (!frames.length) return;
    const ctx = this.context;
    const coords = frames.map(value => ({ x: x(minuteOf(value.at)), y: y(value.equity), value }));
    this.frameHits = coords;
    const area = ctx.createLinearGradient(0, top, 0, bottom);
    area.addColorStop(0, "#6cc6a67a");
    area.addColorStop(1, "#6cc6a60d");
    const [first] = coords;
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (const point of coords.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.strokeStyle = "#177a60";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.lineTo(coords.at(-1).x, bottom);
    ctx.lineTo(first.x, bottom);
    ctx.closePath();
    ctx.fillStyle = area;
    ctx.fill();
  }

  message(width, height, message) {
    const ctx = this.context;
    ctx.fillStyle = "#597267";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = '13px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText(message, width / 2, height / 2);
  }
}
