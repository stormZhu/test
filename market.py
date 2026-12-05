"""CSV parsing and the closed-minute contract for market data adapters."""

import csv
import io
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Iterable, Iterator, Protocol

JST = timezone(timedelta(hours=9), "JST")
MINUTE = timedelta(minutes=1)
SESSIONS = ((time(9), time(11, 30)), (time(12, 30), time(15, 25)))
MORNING_CLOSE, DAY_CLOSE = time(11, 30), time(15, 30)
CSV_FIELDS = ("timestamp_jst", "open", "high", "low", "close", "volume")


class MarketDataError(ValueError):
    pass


@dataclass(frozen=True)
class Minute:
    start: datetime
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    volume: int


@dataclass(frozen=True)
class MarketEvent:
    """A finalized bar or a status update stamped with its observation time."""

    symbol: str
    observed_at: datetime
    status: str
    bar: Minute | None = None


class MarketSource(Protocol):
    """A provider emits increasing, finalized one-minute bars for one symbol."""

    def events(self, symbol: str, day: date) -> Iterator[MarketEvent]: ...


def session_of(timestamp: datetime) -> int | None:
    current = timestamp.time()
    for index, (start, end) in enumerate(SESSIONS):
        if start <= current < end:
            return index
    return None


def available_at(bar: Minute) -> datetime:
    if bar.start.time() in {MORNING_CLOSE, DAY_CLOSE}:
        return bar.start
    return bar.start + MINUTE


def symbol_from_name(filename: str) -> str:
    name = filename.replace("\\", "/").rsplit("/", 1)[-1]
    stem = name.rsplit(".", 1)[0]
    match = re.match(r"^([A-Za-z0-9][A-Za-z0-9.]{0,19})(?:[-_]|$)", stem)
    return match.group(1).upper() if match else "CSV"


class CsvMarketSource:
    def __init__(self, content: str):
        self.days: dict[date, list[Minute]] = defaultdict(list)
        reader = csv.DictReader(io.StringIO(content.lstrip("\ufeff"), newline=""), strict=True)
        try:
            header = [field.strip().lower() for field in (reader.fieldnames or [])]
            missing = [field for field in CSV_FIELDS if field not in header]
            if missing:
                raise MarketDataError(f"第 1 行缺少字段：{', '.join(missing)}。")
            if len(header) != len(set(header)):
                raise MarketDataError("第 1 行含重复字段。")
            reader.fieldnames = header
            seen = set()
            for row in reader:
                if None in row or any(row[field] is None for field in CSV_FIELDS):
                    raise MarketDataError(f"第 {reader.line_num} 行的列数与表头不符。")
                bar = parse_minute(row, reader.line_num)
                if bar.start in seen:
                    raise MarketDataError(f"第 {reader.line_num} 行的时间重复：{bar.start.isoformat()}。")
                seen.add(bar.start)
                self.days[bar.start.date()].append(bar)
        except csv.Error as exc:
            raise MarketDataError(f"第 {reader.line_num} 行的 CSV 格式无效。") from exc
        if not self.days:
            raise MarketDataError("CSV 没有行情记录。")
        for bars in self.days.values():
            bars.sort(key=lambda bar: bar.start)

    def events(self, symbol: str, day: date) -> Iterator[MarketEvent]:
        if day not in self.days:
            raise MarketDataError("CSV 中没有所选交易日。")
        for bar in self.days[day]:
            yield MarketEvent(symbol, available_at(bar), "ready", bar)

    def summary(self) -> dict:
        days = [
            {
                "date": day.isoformat(),
                "count": len(bars),
                "first": bars[0].start.isoformat(timespec="minutes"),
                "last": bars[-1].start.isoformat(timespec="minutes"),
            }
            for day, bars in sorted(self.days.items(), reverse=True)
        ]
        return {"rows": sum(day["count"] for day in days), "days": days}


class ReplayMarketSource:
    """Transport-independent stand-in for a future REST or streaming adapter."""

    def __init__(self, bars: Iterable[Minute]):
        self.bars = tuple(bars)

    def events(self, symbol: str, day: date) -> Iterator[MarketEvent]:
        for bar in self.bars:
            if bar.start.date() == day:
                yield MarketEvent(symbol, available_at(bar), "replay", bar)


def parse_minute(row: dict, line: int) -> Minute:
    try:
        text = row["timestamp_jst"].strip()
        if not re.match(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}", text):
            raise ValueError
        stamp = datetime.fromisoformat(text)
        stamp = stamp.replace(tzinfo=JST) if stamp.tzinfo is None else stamp.astimezone(JST)
        if stamp.second or stamp.microsecond:
            raise ValueError
    except (ValueError, OverflowError) as exc:
        raise MarketDataError(f"第 {line} 行的时间无效。请使用精确到分钟的 ISO 日期时间。") from exc

    try:
        prices = [Decimal(row[field].strip()) for field in ("open", "high", "low", "close")]
        if any(not price.is_finite() or not Decimal("0.000001") <= price <= 10**12 for price in prices):
            raise ValueError
        open_price, high, low, close = prices
        if high < max(open_price, close) or low > min(open_price, close):
            raise ValueError
    except (InvalidOperation, ValueError) as exc:
        raise MarketDataError(f"第 {line} 行的 OHLC 价格无效。请检查价格范围与高低价。") from exc

    try:
        volume = Decimal(row["volume"].strip())
        if not volume.is_finite() or not 0 <= volume <= 10**15 or volume != volume.to_integral_value():
            raise ValueError
    except (InvalidOperation, ValueError) as exc:
        raise MarketDataError(f"第 {line} 行的成交量无效。请输入非负整数。") from exc
    return Minute(stamp, open_price, high, low, close, int(volume))
