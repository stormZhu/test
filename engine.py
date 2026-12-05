"""Deterministic long/short simulator shared by CSV and streaming adapters."""

from collections import deque
from dataclasses import asdict, dataclass
from datetime import date, datetime, time
from decimal import Decimal, InvalidOperation

from market import DAY_CLOSE, JST, MINUTE, MORNING_CLOSE, SESSIONS, MarketDataError, MarketEvent, Minute, available_at

ZERO = Decimal(0)
PRICE_STEP = Decimal("0.000001")
ALGORITHMS = {"regression", "endpoints", "breakout"}


@dataclass(frozen=True)
class Config:
    algorithm: str = "regression"
    lookback: int = 3
    threshold: Decimal = Decimal("0.10")
    atr_buffer: Decimal = Decimal("0.25")
    take_profit: Decimal = Decimal("0.30")
    stop_loss: Decimal = Decimal("0.20")
    capital: Decimal = Decimal("1000000")
    shares: int = 100
    fee: Decimal = ZERO
    slippage_bps: Decimal = ZERO

    @classmethod
    def parse(cls, values: dict):
        if not isinstance(values, dict):
            raise ValueError("交易参数格式无效。")
        defaults = cls()
        algorithm = values.get("algorithm", defaults.algorithm)
        if not isinstance(algorithm, str) or algorithm not in ALGORITHMS:
            raise ValueError("请选择有效的趋势算法。")

        def number(key, label, minimum, maximum, *, integer=False, positive=False):
            try:
                value = Decimal(str(values.get(key, getattr(defaults, key))))
                if not value.is_finite() or not minimum <= value <= maximum:
                    raise ValueError
                if (positive and not value) or (integer and value != value.to_integral_value()):
                    raise ValueError
                return int(value) if integer else value
            except (InvalidOperation, ValueError) as exc:
                valid_range = f"大于 0 且不超过 {maximum}" if positive else f"介于 {minimum} 和 {maximum}"
                suffix = "，且必须是整数" if integer else ""
                raise ValueError(f"{label}须{valid_range}{suffix}。") from exc

        return cls(
            algorithm=algorithm,
            lookback=number("lookback", "观察根数", 2, 35, integer=True),
            threshold=number("threshold", "趋势阈值", 0, 100),
            atr_buffer=number("atr_buffer", "波动缓冲倍数", 0, 10),
            take_profit=number("take_profit", "止盈比例", 0, 99, positive=True),
            stop_loss=number("stop_loss", "止损比例", 0, 99, positive=True),
            capital=number("capital", "初始资金", 0, 10**12, positive=True),
            shares=number("shares", "每笔股数", 1, 10**8, integer=True),
            fee=number("fee", "单边手续费", 0, 10**7),
            slippage_bps=number("slippage_bps", "单边滑点", 0, 1000),
        )


@dataclass
class Position:
    direction: int
    entry_at: datetime
    entry_price: Decimal
    entry_market_open: Decimal
    take_profit: Decimal
    stop_loss: Decimal
    signal: dict


def aggregate(minutes: list[Minute]) -> Minute:
    return Minute(
        minutes[0].start,
        minutes[0].open,
        max(bar.high for bar in minutes),
        min(bar.low for bar in minutes),
        minutes[-1].close,
        sum(bar.volume for bar in minutes),
    )


def trend(closes, algorithm: str) -> Decimal:
    if algorithm == "endpoints":
        change = closes[-1] - closes[0]
    else:
        count = len(closes)
        midpoint = Decimal(count - 1) / 2
        offsets = [index - midpoint for index in range(count)]
        # Relative prices reduce cancellation when prices are large and nearly equal.
        slope = sum(x * (price - closes[0]) for x, price in zip(offsets, closes)) / sum(x * x for x in offsets)
        change = slope * (count - 1)
    return change / closes[0] * 100


def breakout_signal(candles, buffer_multiple: Decimal) -> tuple[int, Decimal, dict]:
    history = list(candles)
    current = history.pop()
    upper = max(candle.high for candle in history)
    lower = min(candle.low for candle in history)
    ranges = [history[0].high - history[0].low]
    for previous, candle in zip(history, history[1:]):
        ranges.append(max(candle.high, previous.close) - min(candle.low, previous.close))
    average_range = sum(ranges) / len(ranges)
    buffer = average_range * buffer_multiple
    above = max(ZERO, current.close - upper)
    below = max(ZERO, lower - current.close)
    direction = int(above > buffer) - int(below > buffer)
    reason = "inside"
    if direction:
        reason = "confirmed"
    elif above or below:
        reason = "below_buffer"
    return direction, (above - below) / history[-1].close * 100, {
        "upper": upper,
        "lower": lower,
        "close": current.close,
        "average_range": average_range,
        "buffer": buffer,
        "reason": reason,
    }


class Simulator:
    def __init__(self, symbol: str, day: date, config: Config):
        self.symbol, self.day, self.config = symbol, day, config
        self.position = None
        self.pending = None
        self.last_regular = None
        self.last_observation = None
        self.last_input = None
        self.last_visible_price = None
        self.source_status = None
        self.source_updates = []
        self.finished = False
        self.realized = config.capital
        self.peak = config.capital
        self.drawdown = ZERO
        self.window = deque(maxlen=config.lookback + int(config.algorithm == "breakout"))
        self.bucket = []
        self.candles = []
        self.frames = []
        self.trades = []
        self.signals = []
        self.missing = []
        self.missing_groups = []
        self.ignored_rows = 0
        self.rows = 0
        self.close_source = None
        self.slip = config.slippage_bps / 10000
        self.clock = iter(self.session_clock())
        self.next_minute = next(self.clock)

    def at(self, value: time) -> datetime:
        return datetime.combine(self.day, value, JST)

    def session_clock(self):
        for start, end in SESSIONS:
            current = self.at(start)
            while current < self.at(end):
                yield current
                current += MINUTE
            if end == MORNING_CLOSE:
                yield self.at(MORNING_CLOSE)

    def advance(self):
        self.next_minute = next(self.clock, None)

    def feed(self, event: MarketEvent):
        if self.finished:
            raise MarketDataError("该交易日已结算。")
        if (event.symbol != self.symbol or event.observed_at.utcoffset() is None
                or (self.last_observation and event.observed_at < self.last_observation)):
            raise MarketDataError("行情事件的标的或观察时间顺序无效。")
        bar = event.bar
        if bar is not None and (
            bar.start.date() != self.day or bar.start.utcoffset() != JST.utcoffset(None)
            or bar.start.second or bar.start.microsecond or event.observed_at < available_at(bar)
            or (self.last_input and bar.start <= self.last_input)
        ):
            raise MarketDataError("行情必须为所选日本交易日内按时间递增的已收盘 1 分钟 K 线。")
        self.last_observation = event.observed_at
        if event.status != self.source_status or event.bar is None:
            self.source_status = event.status
            self.source_updates.append({"at": event.observed_at, "status": event.status})
        if bar is None:
            return
        self.rows += 1
        self.last_input = bar.start
        self.consume_until(bar.start)
        if bar.start.time() == DAY_CLOSE:
            self.settle(bar)
        elif bar.start == self.next_minute:
            self.advance()
            if bar.start.time() == MORNING_CLOSE:
                self.window.clear()
                self.bucket.clear()
                self.last_visible_price = bar.close
                self.record_frame(bar.start)
            else:
                self.regular_minute(bar)
        else:
            self.ignored_rows += 1

    def consume_until(self, until: datetime):
        while self.next_minute is not None and self.next_minute < until:
            stamp = self.next_minute
            self.advance()
            if stamp.time() == MORNING_CLOSE:
                self.window.clear()
                self.bucket.clear()
                continue
            self.missing.append(stamp)
            if self.missing_groups and self.missing_groups[-1]["end"] == stamp:
                self.missing_groups[-1]["end"] += MINUTE
            else:
                self.missing_groups.append({"start": stamp, "end": stamp + MINUTE})
            self.window.clear()
            self.bucket.clear()
            self.skip_pending(stamp, "missing_minute")
            self.record_frame(stamp + MINUTE)

    def regular_minute(self, bar: Minute):
        self.last_regular = bar
        self.last_visible_price = bar.close
        self.try_entry(bar)
        if self.position:
            self.try_exit(bar)
        if bar.start.minute % 5 == 0:
            self.bucket.clear()
        self.bucket.append(bar)
        closed_at = bar.start + MINUTE
        if closed_at.minute % 5 == 0:
            if len(self.bucket) == 5:
                candle = aggregate(self.bucket)
                self.candles.append(candle)
                self.window.append(candle)
                if len(self.window) == self.window.maxlen:
                    self.evaluate_signal(closed_at)
            self.bucket.clear()
        self.record_frame(closed_at)

    def evaluate_signal(self, closed_at: datetime):
        basis = None
        if self.config.algorithm == "breakout":
            direction, change, basis = breakout_signal(self.window, self.config.atr_buffer)
        else:
            change = trend([candle.close for candle in self.window], self.config.algorithm)
            direction = int(change > self.config.threshold) - int(change < -self.config.threshold)
        signal = {
            "id": len(self.signals) + 1,
            "at": closed_at,
            "change": change,
            "direction": direction,
            "status": "neutral",
            "resolved_at": closed_at,
            "known_at": closed_at,
        }
        if basis is not None:
            signal["basis"] = basis
        self.signals.append(signal)
        if not direction:
            return
        if self.position:
            signal["status"] = "holding"
            return
        in_session = any(self.at(start) < closed_at < self.at(end) for start, end in SESSIONS)
        if not in_session:
            signal["status"] = "session_end"
            return
        signal.update(status="pending", resolved_at=None, known_at=None)
        self.pending = signal

    def skip_pending(self, stamp: datetime, reason: str):
        if self.pending:
            self.pending.update(status=reason, resolved_at=stamp, known_at=stamp + MINUTE)
            self.pending = None

    def execution_price(self, raw: Decimal, side: int) -> Decimal:
        return max(PRICE_STEP, (raw * (1 + side * self.slip)).quantize(PRICE_STEP))

    def try_entry(self, bar: Minute):
        if not self.pending:
            return
        if not bar.volume:
            self.skip_pending(bar.start, "zero_volume")
            return
        signal, self.pending = self.pending, None
        direction = signal["direction"]
        price = self.execution_price(bar.open, direction)
        if price * self.config.shares + self.config.fee > self.realized:
            signal.update(status="insufficient_funds", resolved_at=bar.start, known_at=available_at(bar))
            return
        take = price * (1 + direction * self.config.take_profit / 100)
        stop = price * (1 - direction * self.config.stop_loss / 100)
        self.position = Position(direction, bar.start, price, bar.open, take, stop, signal)
        signal.update(status="entered", resolved_at=bar.start, known_at=available_at(bar), entry_price=price)

    def try_exit(self, bar: Minute):
        position = self.position
        direction = position.direction
        take, stop = position.take_profit, position.stop_loss
        favorable = bar.high if direction == 1 else bar.low
        adverse = bar.low if direction == 1 else bar.high

        # Opening price is known to precede the other prices within the bar.
        if direction * (bar.open - stop) <= 0:
            self.close(bar.open, bar, "stop_loss", "open")
        elif direction * (bar.open - take) >= 0:
            self.close(bar.open, bar, "take_profit", "open")
        elif direction * (adverse - stop) <= 0:
            ambiguous = direction * (favorable - take) >= 0
            self.close(stop, bar, "stop_loss", "intrabar", ambiguous=ambiguous)
        elif direction * (favorable - take) >= 0:
            self.close(take, bar, "take_profit", "intrabar")

    def close(self, raw, bar: Minute, reason, phase, *, ambiguous=False, settlement_at=None):
        position, self.position = self.position, None
        price = self.execution_price(raw, -position.direction)
        gross = position.direction * (price - position.entry_price) * self.config.shares
        fees = self.config.fee * 2
        net = gross - fees
        self.realized += net
        self.trades.append({
            "id": len(self.trades) + 1,
            "signal_at": position.signal["at"],
            "signal_id": position.signal["id"],
            "direction": position.direction,
            "entry_at": position.entry_at,
            "entry_price": position.entry_price,
            "entry_market_open": position.entry_market_open,
            "exit_at": settlement_at or bar.start,
            "exit_price": price,
            "exit_phase": phase,
            "reference_at": bar.start if settlement_at else None,
            "exit_reference_price": raw,
            "take_profit_price": position.take_profit,
            "stop_loss_price": position.stop_loss,
            "exit_bar": {"open": bar.open, "high": bar.high, "low": bar.low},
            "reason": reason,
            "ambiguous": ambiguous,
            "shares": self.config.shares,
            "gross": gross,
            "fees": fees,
            "net": net,
            "cumulative": self.realized - self.config.capital,
        })

    def settle(self, auction: Minute | None):
        self.skip_pending(self.at(DAY_CLOSE), "session_end")
        reference = auction or self.last_regular
        self.close_source = "auction" if auction else "estimated" if reference else "unavailable"
        if reference:
            self.last_visible_price = reference.close
            if self.position:
                self.close(reference.close, reference, "day_close", self.close_source,
                           settlement_at=self.at(DAY_CLOSE))
        self.record_frame(self.at(DAY_CLOSE))

    def record_frame(self, stamp: datetime):
        equity = self.realized
        position = self.position
        if position and self.last_visible_price is not None:
            equity += (self.last_visible_price - position.entry_price) * position.direction * self.config.shares
            equity -= self.config.fee
        self.peak = max(self.peak, equity)
        self.drawdown = max(self.drawdown, (self.peak - equity) / self.peak * 100)
        self.frames.append({
            "at": stamp,
            "equity": equity,
            "drawdown_pct": self.drawdown,
            "candle_count": len(self.candles),
            "trade_count": len(self.trades),
            "signal_count": len(self.signals),
            "missing_count": len(self.missing),
            "position": position.direction if position else 0,
        })

    def finish(self) -> dict:
        if self.finished:
            raise MarketDataError("该交易日已结算。")
        if self.close_source is None:
            self.consume_until(self.at(DAY_CLOSE))
            self.settle(None)
        if not self.candles and not self.last_regular and self.close_source != "auction":
            raise MarketDataError("所选日期没有可用的东京交易时段行情。")
        self.finished = True
        net = self.realized - self.config.capital
        count = len(self.trades)
        wins = sum(trade["net"] > 0 for trade in self.trades)
        return {
            "symbol": self.symbol,
            "date": self.day.isoformat(),
            "config": asdict(self.config),
            "metrics": {
                "equity": self.realized,
                "net": net,
                "return_pct": net / self.config.capital * 100,
                "trades": count,
                "wins": wins,
                "win_pct": Decimal(wins) / count * 100 if count else None,
                "drawdown_pct": self.drawdown,
                "fees": self.config.fee * 2 * count,
            },
            "quality": {
                "rows": self.rows,
                "complete_candles": len(self.candles),
                "missing_minutes": len(self.missing),
                "ignored_rows": self.ignored_rows,
                "close_source": self.close_source,
                "gaps": self.missing_groups,
            },
            "candles": [asdict(bar) for bar in self.candles],
            "frames": self.frames,
            "trades": self.trades,
            "signals": self.signals,
            "source_updates": self.source_updates,
        }


def run_backtest(source, symbol: str, day: date, config: Config) -> dict:
    simulator = Simulator(symbol, day, config)
    for event in source.events(symbol, day):
        simulator.feed(event)
    return simulator.finish()
