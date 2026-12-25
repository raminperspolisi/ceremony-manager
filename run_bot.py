from html import escape
from datetime import datetime, timedelta, timezone
import os
import re
import ssl
import time
from pathlib import Path
import requests
from urllib.parse import urlsplit
from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().with_name(".env"))

TELEGRAM_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_ADMIN_CHAT_ID = os.getenv("TELEGRAM_ADMIN_CHAT_ID", "").strip()
SUPABASE_URL = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_KEY = os.getenv("SUPABASE_ANON_KEY", "").strip()
ORDER_APPROVAL_SECRET = os.getenv("TELEGRAM_ORDER_APPROVAL_SECRET", "").strip()
TELEGRAM_REMINDER_SECRET = os.getenv("TELEGRAM_REMINDER_SECRET", "").strip()

TELEGRAM_URL = f"https://api.telegram.org/bot{TELEGRAM_TOKEN}"
SUPABASE_HEADERS = {
    "apikey": SUPABASE_KEY,
    "Authorization": f"Bearer {SUPABASE_KEY}",
    "Content-Type": "application/json",
}
PRODUCTS_PER_PAGE = 8
MAX_CART_QUANTITY = 99
carts = {}
awaiting_receipts = {}
active_stores = {}


def store_user_key(store_identifier, user_id):
    return f"{store_identifier}:{user_id}"


def user_store(user_id):
    return active_stores.get(str(user_id), "initial")


def telegram_request(method, payload):
    response = requests.post(
        f"{TELEGRAM_URL}/{method}",
        json=payload,
        timeout=10,
    )
    if response.status_code == 404:
        return ["initial"]
    response.raise_for_status()
    result = response.json()
    if not result.get("ok"):
        description = telegram_error_description(response)
        detail = f": {description}" if description else ""
        raise RuntimeError(f"Telegram API method {method} failed{detail}")
    return result


def telegram_error_description(response):
    if response is None:
        return None
    try:
        result = response.json()
    except ValueError:
        return None
    if not isinstance(result, dict):
        return None
    description = result.get("description")
    if not isinstance(description, str):
        return None
    description = " ".join(description.split())
    return description[:240] or None


def supabase_error_description(error):
    response = getattr(error, "response", None)
    if response is None:
        return type(error).__name__
    try:
        payload = response.json()
    except ValueError:
        payload = None

    if isinstance(payload, dict):
        code = payload.get("code")
        message = payload.get("message")
        hint = payload.get("hint")
        details = payload.get("details")
        parts = [f"HTTP {response.status_code}"]
        if isinstance(code, str) and code:
            parts.append(f"code {code[:40]}")
        if isinstance(message, str) and message:
            parts.append(message[:240])
        if isinstance(details, str) and details:
            parts.append(details[:180])
        if isinstance(hint, str) and hint:
            parts.append(f"hint: {hint[:180]}")
        return "; ".join(parts)
    return f"HTTP {response.status_code}"


def send_message(chat_id, text, reply_markup=None, parse_mode=None):
    payload = {"chat_id": chat_id, "text": f"\u200f{text}"}
    if reply_markup:
        payload["reply_markup"] = reply_markup
    if parse_mode:
        payload["parse_mode"] = parse_mode
    return telegram_request("sendMessage", payload)


def edit_message_text(chat_id, message_id, text, reply_markup=None):
    payload = {
        "chat_id": chat_id,
        "message_id": message_id,
        "text": f"\u200f{text}",
    }
    if reply_markup is not None:
        payload["reply_markup"] = reply_markup
    return telegram_request("editMessageText", payload)


def answer_callback(callback_query_id, text=None):
    payload = {"callback_query_id": callback_query_id}
    if text:
        payload["text"] = text[:180]
    telegram_request("answerCallbackQuery", payload)


def forward_message(chat_id, from_chat_id, message_id, caption=None):
    payload = {
        "chat_id": chat_id,
        "from_chat_id": from_chat_id,
        "message_id": message_id,
    }
    if caption:
        payload["caption"] = caption[:1024]
    return telegram_request("copyMessage", payload)


def get_products(store_identifier="initial"):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/bot_catalog_for_store",
        json={"p_store_identifier": store_identifier},
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    products = response.json()
    if not isinstance(products, list) or any(
        not isinstance(product, dict) for product in products
    ):
        raise ValueError("Invalid product catalog response.")
    return products


def get_bot_store(store_identifier):
    if not isinstance(store_identifier, str) or not re.fullmatch(
        r"[a-z0-9][a-z0-9-]{2,31}",
        store_identifier,
    ):
        return None

    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/bot_store_info",
        json={"p_store_identifier": store_identifier},
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is None:
        return None
    if (
        not isinstance(result, dict)
        or result.get("store_identifier") != store_identifier
        or not isinstance(result.get("is_initial"), bool)
    ):
        raise ValueError("Invalid bot store lookup response.")
    return result


def get_bot_store_admin(store_identifier):
    if not ORDER_APPROVAL_SECRET:
        return None
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/bot_store_admin",
        json={
            "p_store_identifier": store_identifier,
            "p_approval_secret": ORDER_APPROVAL_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is None:
        return None
    if (
        not isinstance(result, dict)
        or result.get("store_identifier") != store_identifier
        or not isinstance(result.get("admin_chat_id"), str)
        or not result["admin_chat_id"].lstrip("-").isdigit()
    ):
        raise ValueError("Invalid bot store admin response.")
    return result


def create_order(customer, username, telegram_user_id, items, store_identifier="initial"):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/submit_bot_order_for_store",
        json={
            "p_store_identifier": store_identifier,
            "p_telegram_user_id": str(telegram_user_id),
            "p_customer_name": customer,
            "p_telegram_username": username or "",
            "p_items": items,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or result.get("id") is None:
        raise ValueError("Invalid order submission response.")
    return result


def process_bot_order_action(order_id, action, store_identifier="initial"):
    if not ORDER_APPROVAL_SECRET:
        raise RuntimeError("TELEGRAM_ORDER_APPROVAL_SECRET is not configured.")
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/process_bot_order_action_for_store",
        json={
            "p_store_identifier": store_identifier,
            "p_order_id": int(order_id),
            "p_action": action,
            "p_approval_secret": ORDER_APPROVAL_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or result.get("id") is None:
        raise ValueError("Invalid order action response.")
    return result


def get_bot_store_identifiers():
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/bot_store_identifiers",
        json={},
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, list) or any(
        not isinstance(identifier, str) for identifier in result
    ):
        raise ValueError("Invalid bot store identifiers response.")
    return result


def claim_bot_order_payment_notification(store_identifier="initial"):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/claim_bot_order_payment_notification_for_store",
        json={
            "p_store_identifier": store_identifier,
            "p_approval_secret": ORDER_APPROVAL_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is not None and (
        not isinstance(result, dict)
        or result.get("id") is None
        or result.get("telegram_user_id") is None
        or result.get("store_identifier") != store_identifier
    ):
        raise ValueError("Invalid payment notification claim response.")
    return result


def complete_bot_order_payment_notification(order_id, store_identifier="initial"):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/complete_bot_order_payment_notification_for_store",
        json={
            "p_store_identifier": store_identifier,
            "p_order_id": int(order_id),
            "p_approval_secret": ORDER_APPROVAL_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or result.get("id") is None:
        raise ValueError("Invalid payment notification completion response.")
    return result


def save_bot_order_address(telegram_user_id, address, store_identifier=None):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/submit_bot_order_address_for_store",
        json={
            "p_store_identifier": store_identifier,
            "p_telegram_user_id": str(telegram_user_id),
            "p_address": address,
            "p_approval_secret": ORDER_APPROVAL_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or "found" not in result:
        raise ValueError("Invalid order address response.")
    return result


def complete_telegram_reminder_link(token, telegram_user_id, chat_id, username):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/complete_telegram_reminder_link",
        json={
            "p_token": token,
            "p_telegram_user_id": str(telegram_user_id),
            "p_chat_id": str(chat_id),
            "p_telegram_username": username or "",
            "p_reminder_secret": TELEGRAM_REMINDER_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or result.get("linked") is not True:
        raise ValueError("Invalid Telegram reminder link response.")
    return result


def claim_telegram_event_reminder():
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/claim_telegram_event_reminder",
        json={"p_reminder_secret": TELEGRAM_REMINDER_SECRET},
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is not None and (
        not isinstance(result, dict)
        or not result.get("link_id")
        or not result.get("event_id")
        or not result.get("chat_id")
        or not result.get("event_date")
        or result.get("days_before") not in {1, 7}
        or not isinstance(result.get("pending_tasks"), list)
    ):
        raise ValueError("Invalid Telegram event reminder claim response.")
    return result


def finish_telegram_event_reminder(reminder, sent):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/finish_telegram_event_reminder",
        json={
            "p_link_id": reminder["link_id"],
            "p_event_id": reminder["event_id"],
            "p_event_date": reminder["event_date"],
            "p_days_before": reminder["days_before"],
            "p_sent": sent,
            "p_reminder_secret": TELEGRAM_REMINDER_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is not True:
        raise ValueError("Telegram event reminder completion made no change.")


def telegram_event_reminder_message(reminder):
    days_before = int(reminder["days_before"])
    timing = "فردا" if days_before == 1 else f"{persian_digits(days_before)} روز دیگر"
    title = str(reminder.get("event_type") or "مراسم").strip()[:120]
    customer = str(reminder.get("customer_name") or "مشتری ثبت‌نشده").strip()[:160]
    event_date = str(reminder.get("event_date") or "").strip()[:20]
    tasks = [str(task).strip() for task in reminder["pending_tasks"] if str(task).strip()]
    lines = [
        "🔔 یادآوری مراسم",
        "──────────────",
        f"⏳ زمان باقی‌مانده: {timing}",
        f"🎉 نوع مراسم: {title}",
        f"👤 مشتری: {customer}",
        f"📅 تاریخ: {persian_digits(event_date)}",
        "",
        "📋 کارهای انجام‌نشدهٔ چک‌لیست:",
    ]
    if tasks:
        lines.extend(f"• {task[:180]}" for task in tasks[:15])
        pending_count = int(reminder.get("pending_task_count", len(tasks)))
        if pending_count > len(tasks):
            lines.append(f"و {persian_digits(pending_count - len(tasks))} کار دیگر")
    else:
        lines.append("موردی باقی نمانده است.")
    return "\n".join(lines)[:3900]


def process_pending_telegram_event_reminders(limit=20):
    if not TELEGRAM_REMINDER_SECRET:
        return
    for _ in range(limit):
        try:
            reminder = claim_telegram_event_reminder()
        except (requests.RequestException, ValueError) as error:
            print(
                f"Telegram event reminder lookup failed "
                f"({supabase_error_description(error)})."
            )
            return
        if reminder is None:
            return

        try:
            send_message(
                reminder["chat_id"],
                telegram_event_reminder_message(reminder),
            )
        except (requests.RequestException, RuntimeError) as error:
            print(
                f"Telegram event reminder delivery failed "
                f"({type(error).__name__}); it will be retried."
            )
            sent = False
        else:
            sent = True

        try:
            finish_telegram_event_reminder(reminder, sent)
        except (requests.RequestException, ValueError) as error:
            print(
                f"Telegram event reminder completion failed "
                f"({supabase_error_description(error)}); it will be retried."
            )
            return


def claim_custom_telegram_event_reminder():
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/claim_custom_telegram_event_reminder",
        json={"p_reminder_secret": TELEGRAM_REMINDER_SECRET},
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is not None and (
        not isinstance(result, dict)
        or not result.get("id")
        or not result.get("chat_id")
        or not result.get("event_date")
        or not isinstance(result.get("pending_tasks"), list)
    ):
        raise ValueError("Invalid custom Telegram reminder claim response.")
    return result


def finish_custom_telegram_event_reminder(reminder_id, sent):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/finish_custom_telegram_event_reminder",
        json={
            "p_reminder_id": reminder_id,
            "p_sent": sent,
            "p_reminder_secret": TELEGRAM_REMINDER_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    if response.json() is not True:
        raise ValueError("Custom Telegram reminder completion made no change.")


def custom_telegram_event_reminder_message(reminder):
    title = str(reminder.get("event_type") or "مراسم").strip()[:120]
    customer = str(reminder.get("customer_name") or "مشتری ثبت‌نشده").strip()[:160]
    event_date = str(reminder.get("event_date") or "").strip()[:20]
    tasks = [str(task).strip() for task in reminder["pending_tasks"] if str(task).strip()]
    lines = [
        "🔔 یادآوری زمان‌بندی‌شدهٔ مراسم",
        "──────────────",
        f"🎉 نوع مراسم: {title}",
        f"👤 مشتری: {customer}",
        f"📅 تاریخ مراسم: {persian_digits(event_date)}",
        "",
        "📋 کارهای انجام‌نشدهٔ چک‌لیست:",
    ]
    if tasks:
        lines.extend(f"• {task[:180]}" for task in tasks[:15])
        pending_count = int(reminder.get("pending_task_count", len(tasks)))
        if pending_count > len(tasks):
            lines.append(f"و {persian_digits(pending_count - len(tasks))} کار دیگر")
    else:
        lines.append("موردی باقی نمانده است.")
    return "\n".join(lines)[:3900]


def process_pending_custom_telegram_event_reminders(limit=20):
    if not TELEGRAM_REMINDER_SECRET:
        return
    for _ in range(limit):
        try:
            reminder = claim_custom_telegram_event_reminder()
        except (requests.RequestException, ValueError) as error:
            print(
                f"Custom Telegram reminder lookup failed "
                f"({supabase_error_description(error)})."
            )
            return
        if reminder is None:
            return

        try:
            send_message(
                reminder["chat_id"],
                custom_telegram_event_reminder_message(reminder),
            )
        except (requests.RequestException, RuntimeError) as error:
            print(
                f"Custom Telegram reminder delivery failed "
                f"({type(error).__name__}); it will be retried."
            )
            sent = False
        else:
            sent = True

        try:
            finish_custom_telegram_event_reminder(reminder["id"], sent)
        except (requests.RequestException, ValueError) as error:
            print(
                f"Custom Telegram reminder completion failed "
                f"({supabase_error_description(error)}); it will be retried."
            )
            return


def claim_telegram_workspace_task_reminder():
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/claim_telegram_workspace_task_reminder",
        json={"p_reminder_secret": TELEGRAM_REMINDER_SECRET},
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    result = response.json()
    if result is not None:
        if (
            not isinstance(result, dict)
            or not result.get("id")
            or not result.get("chat_id")
            or not result.get("title")
            or not result.get("remind_at")
        ):
            raise ValueError("Invalid Telegram workspace task reminder claim response.")
        datetime.fromisoformat(str(result["remind_at"]).replace("Z", "+00:00"))
    return result


def finish_telegram_workspace_task_reminder(reminder_id, sent):
    response = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/finish_telegram_workspace_task_reminder",
        json={
            "p_reminder_id": reminder_id,
            "p_sent": sent,
            "p_reminder_secret": TELEGRAM_REMINDER_SECRET,
        },
        headers=SUPABASE_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    if response.json() is not True:
        raise ValueError("Telegram workspace task reminder completion made no change.")


def telegram_workspace_task_reminder_message(reminder):
    timestamp = datetime.fromisoformat(
        str(reminder["remind_at"]).replace("Z", "+00:00")
    )
    if timestamp.tzinfo is None:
        raise ValueError("Workspace task reminder timestamp must include a timezone.")
    tehran_time = timestamp.astimezone(timezone(timedelta(hours=3, minutes=30)))
    title = str(reminder["title"]).strip()[:180]
    notes = str(reminder.get("notes") or "").strip()[:2000]
    lines = [
        "🔔 یادآوری کار دفترچه",
        "──────────────",
        f"📌 عنوان: {title}",
    ]
    if notes:
        lines.extend(["📝 یادداشت:", notes])
    lines.append(
        f"🕒 زمان اعلان: {persian_digits(tehran_time.strftime('%Y-%m-%d %H:%M'))}"
    )
    return "\n".join(lines)[:3900]


def process_pending_telegram_workspace_task_reminders(limit=20):
    if not TELEGRAM_REMINDER_SECRET:
        return
    for _ in range(limit):
        try:
            reminder = claim_telegram_workspace_task_reminder()
        except (requests.RequestException, ValueError) as error:
            print(
                f"Telegram workspace task reminder lookup failed "
                f"({supabase_error_description(error)})."
            )
            return
        if reminder is None:
            return

        try:
            send_message(
                reminder["chat_id"],
                telegram_workspace_task_reminder_message(reminder),
            )
        except (requests.RequestException, RuntimeError, ValueError) as error:
            print(
                f"Telegram workspace task reminder delivery failed "
                f"({type(error).__name__}); it will be retried."
            )
            sent = False
        else:
            sent = True

        try:
            finish_telegram_workspace_task_reminder(reminder["id"], sent)
        except (requests.RequestException, ValueError) as error:
            print(
                f"Telegram workspace task reminder completion failed "
                f"({supabase_error_description(error)}); it will be retried."
            )
            return


def handle_telegram_reminder_link(message):
    user = message.get("from") or {}
    chat = message.get("chat") or {}
    text = message.get("text")
    if not isinstance(text, str) or not text.lstrip().startswith("/link"):
        return False
    parts = text.strip().split(maxsplit=1)
    command = parts[0] if parts else ""
    if command.partition("@")[0] != "/link":
        return False
    chat_id = str(chat.get("id") or "")
    telegram_user_id = str(user.get("id") or "")
    if chat.get("type") != "private" or chat_id != telegram_user_id:
        send_message(chat.get("id"), "اتصال اعلان‌ها فقط از گفت‌وگوی خصوصی ربات ممکن است.")
        return True
    if not TELEGRAM_REMINDER_SECRET:
        send_message(chat_id, "اتصال اعلان مراسم فعلاً پیکربندی نشده است.")
        return True
    token = "".join(parts[1].split()) if len(parts) > 1 else ""
    token = token.replace("\u200b", "").replace("\u200e", "").replace("\u200f", "")
    if len(token) != 64 or any(character not in "0123456789abcdef" for character in token):
        send_message(chat_id, "کد اتصال معتبر نیست؛ از پروفایل برنامه کد تازه بگیرید.")
        return True
    try:
        complete_telegram_reminder_link(
            token,
            telegram_user_id,
            chat_id,
            user.get("username"),
        )
    except requests.HTTPError as error:
        description = supabase_error_description(error)
        print(f"Telegram reminder link failed ({description}).")
        send_message(
            chat_id,
            "اتصال انجام نشد؛ کد ممکن است منقضی یا قبلاً استفاده شده باشد. از برنامه کد تازه بگیرید.",
        )
    except (requests.RequestException, ValueError) as error:
        print(f"Telegram reminder link failed ({type(error).__name__}).")
        send_message(chat_id, "اتصال تلگرام ناموفق بود؛ کمی بعد دوباره تلاش کنید.")
    else:
        send_message(
            chat_id,
            "✅ تلگرام به اعلان‌های مراسم این فضای کاری متصل شد. "
            "از این پس ۷ روز و ۱ روز قبل از مراسم یادآوری می‌گیرید.",
        )
    return True


def price_level_lines(product):
    levels = (
        ("price_level1", "قیمت سطح ۱"),
        ("price_level2", "قیمت سطح ۲"),
        ("price_level3", "قیمت سطح ۳"),
    )
    return [
        f"{label}: {format_price(product.get(key))}"
        for key, label in levels
    ]


def order_admin_message(order, customer, username, telegram_user_id):
    lines = [
        f"🛎 پیش‌فاکتور سفارش #{order['id']}",
        f"مشتری: {customer}",
        f"شناسه تلگرام: {telegram_user_id}",
    ]
    if username:
        lines.append(f"نام کاربری: @{username}")
    lines.extend(["", "──────────────", "📋 اقلام سفارش"])

    order_items = order.get("items")
    if not isinstance(order_items, list):
        order_items = []
    for item in order_items:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "کالای بدون عنوان").strip()
        quantity = item.get("quantity", 1)
        unit_price = item.get("unit_price", item.get("price_level1"))
        lines.append(f"• {title} × {persian_digits(quantity)}")
        lines.append(f"  قیمت واحد: {format_price(unit_price)}")
    if order.get("total_price") is None:
        lines.extend([
            "",
            "💵 جمع کل: نامشخص",
            "برای تأیید، ابتدا مبلغ نهایی را در پنل سفارش‌ها ثبت کنید.",
        ])
    else:
        lines.extend([
            "",
            f"💵 جمع کل: {format_price(order['total_price'])}",
        ])
    lines.extend(["", "وضعیت: در انتظار بررسی مدیر"])
    message = "\n".join(lines)
    if len(message) > 3900:
        message = (
            message[:3880].rsplit("\n", 1)[0]
            + "\n…\nجزئیات کامل در پنل سفارش‌های ربات"
        )
    return message


def admin_order_keyboard(order_id, store_identifier="initial"):
    if store_identifier == "initial":
        return {
            "inline_keyboard": [[
                {"text": "✅ تایید سفارش", "callback_data": f"order:approve:{order_id}"},
                {"text": "❌ رد سفارش", "callback_data": f"order:reject:{order_id}"},
            ]]
        }
    return {
        "inline_keyboard": [[
            {
                "text": "✅ تایید سفارش",
                "callback_data": f"order:approve:{store_identifier}:{order_id}",
            },
            {
                "text": "❌ رد سفارش",
                "callback_data": f"order:reject:{store_identifier}:{order_id}",
            },
        ]]
    }


def notify_admin_order(order, customer, username, telegram_user_id, store_identifier="initial"):
    try:
        store_admin = get_bot_store_admin(store_identifier)
    except (requests.RequestException, ValueError) as error:
        print(f"Store admin lookup failed ({type(error).__name__}); details omitted.")
        return False
    admin_chat_id = (
        store_admin.get("admin_chat_id")
        if store_admin and store_admin.get("admin_chat_id")
        else TELEGRAM_ADMIN_CHAT_ID if store_identifier == "initial" else None
    )
    if not admin_chat_id:
        print(f"Store admin is not configured: store={store_identifier}.")
        return False
    try:
        send_message(
            admin_chat_id,
            order_admin_message(order, customer, username, telegram_user_id),
            admin_order_keyboard(order["id"], store_identifier),
        )
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else "unknown"
        description = telegram_error_description(error.response)
        if description:
            print(
                f"Admin order notification failed (HTTP status: {status}): "
                f"{description}"
            )
        else:
            print(
                f"Admin order notification failed (HTTP status: {status}); "
                "details omitted."
            )
        return False
    except requests.RequestException as error:
        print(f"Admin order notification failed ({type(error).__name__}).")
        return False
    return True


def product_group(product):
    item_type = str(product.get("item_type") or "sale").strip().lower()
    return "rent" if item_type in {"rent", "اجاره", "اجاره‌ای", "اجاره اي"} else "sale"


def group_label(group):
    return "اجاره‌ای" if group == "rent" else "فروشی"


def format_price(value):
    if value is None:
        return "توافقی / نامشخص"
    try:
        return f"{int(float(value)):,} تومان"
    except (TypeError, ValueError, OverflowError):
        return "توافقی / نامشخص"


def persian_digits(value):
    return str(value).translate(str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹"))


def product_button_label(product):
    name = str(product.get("title") or "بدون عنوان").strip()
    if len(name) > 20:
        name = name[:19].rstrip() + "…"
    price = product.get("price_level1")
    if price is None:
        short_price = "توافقی"
    else:
        try:
            short_price = f"{int(float(price)):,} ت"
        except (TypeError, ValueError, OverflowError):
            short_price = "توافقی"
    return f"💍 {name} | 💵 {persian_digits(short_price)}"


def customer_order_message(order):
    order_id = persian_digits(order["id"])
    total_price = order.get("total_price")
    total_line = (
        f"\n💵 مبلغ فعلی: {format_price(total_price)}"
        if total_price is not None
        else "\n💵 مبلغ نهایی پس از بررسی مدیر اعلام می‌شود."
    )
    return (
        f"درخواست خرید شما با شمارهٔ #{order_id} ثبت شد و در انتظار بررسی مدیر است."
        f"{total_line}\n"
        "لطفاً تا زمان تأیید سفارش، وجهی واریز نکنید."
    )


def payment_instruction_message(order):
    if order.get("total_price") is None:
        raise ValueError("Approved order has no payable amount.")

    payment_info = order.get("payment_info") or {}
    card_number = str(payment_info.get("card_number") or "").strip()
    holder_name = str(payment_info.get("holder_name") or "").strip()
    if len(card_number) != 16 or not card_number.isascii() or not card_number.isdigit():
        raise ValueError("Approved order has no valid bank card number.")
    if not holder_name:
        raise ValueError("Approved order has no bank account holder name.")

    lines = [
        f"✨ سفارش شما با موفقیت تایید شد. (#{persian_digits(order['id'])})",
        f"💵 مبلغ قابل پرداخت: {format_price(order['total_price'])}",
        "",
        "💳 اطلاعات واریز کارت‌به‌کارت:",
        f"شماره کارت:\n<code>{card_number}</code>",
        f"به نام: {escape(holder_name)}",
    ]
    bank_name = str(payment_info.get("bank_name") or "").strip()
    if bank_name:
        lines.append(f"بانک: {escape(bank_name)}")
    lines.extend([
        "",
        "پس از واریز، تصویر یا فایل رسید را برای مدیر ارسال کنید.",
        "رسید به‌تنهایی پرداخت را تأیید نمی‌کند؛ وضعیت تا بررسی مدیر، «نیازمند بررسی مدیر» می‌ماند.",
        "",
        "لطفاً آدرس دقیق و شماره تماس خود را هم برای ارسال سفارش در همین گفت‌وگو بفرستید.",
    ])
    return "\n".join(lines)


def process_pending_payment_notifications(limit=10):
    try:
        store_identifiers = get_bot_store_identifiers()
    except (requests.RequestException, ValueError) as error:
        print(f"Store list lookup failed ({supabase_error_description(error)}).")
        return

    for store_identifier in store_identifiers:
        for _ in range(limit):
            try:
                order = claim_bot_order_payment_notification(store_identifier)
            except (requests.RequestException, ValueError, RuntimeError) as error:
                print(
                    f"Approved order notification lookup failed for "
                    f"store={store_identifier} ({supabase_error_description(error)})."
                )
                break
            if order is None:
                break

            order_id = order["id"]
            customer_id = order["telegram_user_id"]
            try:
                send_message(
                    customer_id,
                    payment_instruction_message(order),
                    {
                        "inline_keyboard": [[
                            {
                                "text": "📤 ارسال رسید و فیش پرداخت",
                                "callback_data": (
                                    f"order:receipt:{order_id}"
                                    if store_identifier == "initial"
                                    else f"order:receipt:{store_identifier}:{order_id}"
                                ),
                            }
                        ]]
                    },
                    parse_mode="HTML",
                )
            except (requests.RequestException, RuntimeError, ValueError) as error:
                print(
                    f"Approved order payment notification failed "
                    f"({type(error).__name__}); it will be retried."
                )
                continue

            try:
                result = (
                    complete_bot_order_payment_notification(order_id)
                    if store_identifier == "initial"
                    else complete_bot_order_payment_notification(order_id, store_identifier)
                )
                if not result.get("changed"):
                    print(
                        f"Payment notification completion made no change: "
                        f"order_id={order_id}."
                    )
                    continue
            except (requests.RequestException, ValueError, RuntimeError) as error:
                print(
                    f"Payment notification completion failed "
                    f"({type(error).__name__}); it will be retried."
                )
                continue
            print(f"Approved order payment message sent: order_id={order_id}.")


def main_menu():
    return {
        "inline_keyboard": [
            [
                {"text": "📂 مشاهده دسته‌ها", "callback_data": "categories"},
                {"text": "🛍 سفارش جدید", "callback_data": "new_order"},
            ],
            [{"text": "🛒 سبد خرید", "callback_data": "cart"}],
        ]
    }


def handle_start_message(message):
    text = message.get("text")
    if not isinstance(text, str):
        return False

    parts = text.strip().split(maxsplit=1)
    command = parts[0].partition("@")[0] if parts else ""
    if command != "/start":
        return False

    chat_id = (message.get("chat") or {}).get("id")
    store_identifier = parts[1].strip() if len(parts) > 1 else None
    telegram_user_id = str((message.get("from") or {}).get("id") or "")
    access_code_match = re.fullmatch(r"invite_([A-HJ-NP-Z2-9]{12})", store_identifier or "")
    if access_code_match:
        if (message.get("chat") or {}).get("type") != "private":
            send_message(chat_id, "برای دریافت کد امنیتی، پیوند را در گفت‌وگوی خصوصی با ربات باز کنید.")
            return True
        send_message(
            chat_id,
            f"کد امنیتی ورود شما: {access_code_match.group(1)}\nاین کد یک‌بارمصرف است؛ آن را با دیگران به اشتراک نگذارید.",
        )
        return True
    if store_identifier:
        try:
            store = get_bot_store(store_identifier)
        except (requests.RequestException, ValueError) as error:
            print(f"Bot store lookup failed ({type(error).__name__}); details omitted.")
            send_message(
                chat_id,
                "این پیوند فروشگاه معتبر نیست یا فعلاً در دسترس نیست.",
            )
            return True

        if store is None:
            send_message(chat_id, "این پیوند فروشگاه معتبر نیست.")
            return True
    else:
        store_identifier = "initial"
    if telegram_user_id:
        active_stores[telegram_user_id] = store_identifier

    send_message(
        chat_id,
        "💍 به فروشگاه تشریفات آژو خوش آمدید.\n"
        "──────────────\n"
        "برای دیدن خدمات، قیمت‌ها و ثبت سفارش یکی از گزینه‌ها را انتخاب کنید.",
        main_menu(),
    )
    return True


def catalog_or_notify(chat_id, store_identifier="initial"):
    try:
        return get_products(store_identifier)
    except (requests.RequestException, ValueError) as error:
        if isinstance(error, requests.HTTPError) and error.response is not None:
            status = error.response.status_code
            if status == 404:
                reason = "RPC bot_catalog was not found; run the catalog migration."
            elif status in {401, 403}:
                reason = "Supabase rejected the anon key or RPC permission."
            else:
                reason = f"Supabase returned HTTP {status}."
            print(f"Catalog request failed: {reason}")
        elif isinstance(error, requests.Timeout):
            print("Catalog request timed out; check internet access and Supabase availability.")
        elif isinstance(error, requests.exceptions.SSLError) or isinstance(error, ssl.SSLError):
            print("Catalog TLS connection failed; check system date and network security settings.")
        elif isinstance(error, requests.ConnectionError):
            print(
                "Catalog request could not connect; verify internet access, "
                "Supabase URL, proxy, or firewall."
            )
        elif isinstance(error, ValueError):
            print("Catalog response was not valid JSON or had an unexpected format.")
        else:
            print(f"Catalog request failed ({type(error).__name__}); details omitted.")
        send_message(
            chat_id,
            "فعلاً دریافت فهرست محصولات ممکن نیست. کمی بعد دوباره تلاش کنید.",
        )
        return None


def send_categories(chat_id, products):
    available = {product_group(product) for product in products}
    groups = [group for group in ("sale", "rent") if group in available]
    if not groups:
        send_message(
            chat_id,
            "💍 خدمات و محصولات تشریفات\n──────────────\nفعلاً موردی برای نمایش نیست.",
            main_menu(),
        )
        return

    keyboard = [[
        {
            "text": f"✨ {group_label(group)}",
            "callback_data": f"category:{group}",
        }
        for group in groups
    ]]
    keyboard.append([{"text": "🔙 منوی اصلی", "callback_data": "home"}])
    send_message(
        chat_id,
        "💍 دسته‌بندی خدمات و محصولات\n──────────────\nدستهٔ موردنظر را انتخاب کنید:",
        {"inline_keyboard": keyboard},
    )


def send_products(chat_id, user_id, products, group=None, page=0):
    if group:
        products = [item for item in products if product_group(item) == group]
    group_key = group or "all"
    products = [
        item for item in products
        if str(item.get("id", "")).strip()
        and len(
            f"detail:{str(item.get('id')).strip()}:{group_key}:{page}".encode("utf-8")
        ) <= 64
    ]
    if not products:
        send_message(
            chat_id,
            "📋 فهرست خدمات\n──────────────\nدر این دسته موردی برای نمایش نیست.",
            main_menu(),
        )
        return

    page_count = (len(products) + PRODUCTS_PER_PAGE - 1) // PRODUCTS_PER_PAGE
    page = max(0, min(page, page_count - 1))
    page_products = products[page * PRODUCTS_PER_PAGE:(page + 1) * PRODUCTS_PER_PAGE]
    title = (
        f"محصولات دستهٔ {group_label(group)}:"
        if group
        else "محصولات موجود برای سفارش:"
    )
    keyboard = []
    listing = [
        f"💍 {title}",
        "──────────────",
        "برای مشاهدهٔ قیمت‌ها و جزئیات، یک گزینه را انتخاب کنید.",
    ]
    product_buttons = []
    for product in page_products:
        product_id = str(product.get("id", "")).strip()
        product_buttons.append({
            "text": product_button_label(product),
            "callback_data": f"detail:{product_id}:{group_key}:{page}",
        })

    keyboard.extend(
        product_buttons[index:index + 2]
        for index in range(0, len(product_buttons), 2)
    )

    paging = []
    if page > 0:
        paging.append({
            "text": "⬅️ قبلی",
            "callback_data": f"products:{group or 'all'}:{page - 1}",
        })
    if page + 1 < page_count:
        paging.append({
            "text": "بعدی ➡️",
            "callback_data": f"products:{group or 'all'}:{page + 1}",
        })
    if paging:
        keyboard.append(paging)
    if page_count > 1:
        keyboard.append([{
            "text": f"صفحهٔ {persian_digits(page + 1)} از {persian_digits(page_count)}",
            "callback_data": "noop",
        }])
    if carts.get(str(user_id)):
        keyboard.append([{"text": "🛒 مشاهدهٔ سبد خرید", "callback_data": "cart"}])
    keyboard.extend([
        [{"text": "📂 دسته‌ها", "callback_data": "categories"}],
        [{"text": "🔙 بازگشت به منوی اصلی", "callback_data": "home"}],
    ])
    send_message(chat_id, "\n".join(listing), {"inline_keyboard": keyboard})


def send_product_details(chat_id, product, group, page):
    product_id = str(product.get("id", "")).strip()
    title = str(product.get("title") or "بدون عنوان").strip()
    description = str(product.get("description") or "").strip()
    if len(description) > 1200:
        description = description[:1197].rstrip() + "…"

    lines = [
        f"💍 {title}",
        "──────────────",
        f"🏷️ نوع: {group_label(product_group(product))}",
        "💵 قیمت‌ها:",
        *price_level_lines(product),
    ]
    if description:
        lines.extend(["", f"✨ توضیحات: {description}"])

    keyboard = [
        [{
            "text": "➕ افزودن به سبد خرید",
            "callback_data": f"add:{product_id}:{group}:{page}",
        }],
        [{
            "text": "🔙 بازگشت به فهرست",
            "callback_data": f"products:{group}:{page}",
        }],
        [{"text": "🔙 بازگشت به منوی اصلی", "callback_data": "home"}],
    ]
    send_message(chat_id, "\n".join(lines), {"inline_keyboard": keyboard})


def send_cart(chat_id, user_id, products, store_identifier="initial"):
    cart_key = store_user_key(store_identifier, user_id)
    user_cart = carts.get(cart_key, {})
    if not user_cart:
        send_message(
            chat_id,
            "🛒 سبد خرید شما خالی است.\n──────────────\nبرای شروع، خدمات موردنظرتان را انتخاب کنید.",
            main_menu(),
        )
        return

    products_by_id = {str(item.get("id")): item for item in products}
    lines = ["🛒 سبد خرید شما", "──────────────"]
    keyboard = []

    for index, (product_id, quantity) in enumerate(user_cart.items()):
        product = products_by_id.get(product_id)
        if not product:
            lines.append(f"شناسهٔ {product_id}: این محصول دیگر در فهرست نیست.")
            keyboard.append([{
                "text": f"حذف محصول ناموجود ({product_id[:12]})",
                "callback_data": f"remove:{product_id}",
            }])
            continue

        title = str(product.get("title") or "بدون عنوان")
        lines.append(f"💍 {title} × {persian_digits(quantity)}")
        lines.extend(price_level_lines(product))
        if index + 1 < len(user_cart):
            lines.append("──────────────")
        keyboard.append([{
            "text": f"➖ {title[:32]}",
            "callback_data": f"remove:{product_id}",
        }])

    lines.append("\n💵 مبلغ نهایی بر اساس قیمت سطح ۱ محاسبه می‌شود.")
    lines.append("اگر قیمت سطح ۱ کالایی ثبت نشده باشد، مدیر مبلغ را جداگانه اعلام می‌کند.")
    lines.append("موجودی انبار با ثبت سفارش تغییر نمی‌کند.")
    keyboard.extend([
        [{"text": "🛒 ثبت سفارش نهایی", "callback_data": "checkout"}],
        [{"text": "🛍 ادامهٔ انتخاب", "callback_data": "new_order"}],
        [{"text": "🔙 بازگشت به منوی اصلی", "callback_data": "home"}],
    ])
    send_message(chat_id, "\n".join(lines), {"inline_keyboard": keyboard})


def submit_order(chat_id, user, products, store_identifier="initial"):
    user_id = str(user["id"])
    cart_key = store_user_key(store_identifier, user_id)
    user_cart = carts.get(cart_key, {})
    if not user_cart:
        send_message(chat_id, "سبد خرید شما خالی است.", main_menu())
        return

    products_by_id = {str(item.get("id")): item for item in products}
    selected = []
    for product_id, quantity in user_cart.items():
        product = products_by_id.get(product_id)
        if not product:
            send_message(
                chat_id,
                "یکی از محصولات سبد دیگر موجود نیست؛ سبد خرید را بررسی کنید.",
                {"inline_keyboard": [[{
                    "text": "🛒 بررسی سبد",
                    "callback_data": "cart",
                }]]},
            )
            return
        selected.append((product, quantity))

    customer = " ".join(
        part.strip()
        for part in (
            str(user.get("first_name") or ""),
            str(user.get("last_name") or ""),
        )
        if part.strip()
    ) or "مشتری تلگرام"
    order_items = [
        {"id": str(product.get("id")), "quantity": quantity}
        for product, quantity in selected
    ]
    try:
        order = create_order(
            customer,
            str(user.get("username") or ""),
            user_id,
            order_items,
            store_identifier,
        )
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else "unknown"
        print(f"Order registration failed (HTTP status: {status}); details omitted.")
        if status == 404:
            customer_message = (
                "ثبت سفارش هنوز در پایگاه داده فعال نیست. مدیر باید migrationهای "
                "سفارش ربات را در Supabase اجرا کند؛ سبد خرید پاک نشده است."
            )
        elif status in {401, 403}:
            customer_message = (
                "دسترسی ثبت سفارش در Supabase تأیید نشد؛ لطفاً مدیر تنظیمات را بررسی کند. "
                "سبد خرید پاک نشده است."
            )
        else:
            customer_message = (
                "ثبت سفارش در نرم‌افزار ناموفق بود. لطفاً کمی بعد دوباره تلاش کنید؛ "
                "سبد خرید پاک نشده است."
            )
        send_message(
            chat_id,
            customer_message,
        )
        return
    except (requests.RequestException, ValueError) as error:
        print(f"Order registration failed ({type(error).__name__}); details omitted.")
        send_message(
            chat_id,
            "ارتباط برای ثبت سفارش برقرار نشد. لطفاً دوباره تلاش کنید؛ "
            "سبد خرید پاک نشده است.",
        )
        return

    admin_notified = notify_admin_order(
        order,
        customer,
        str(user.get("username") or ""),
        user_id,
        store_identifier,
    )
    carts.pop(cart_key, None)
    notification_status = (
        "مدیر هم از طریق تلگرام مطلع شد."
        if admin_notified
        else "سفارش ذخیره شد، اما اعلان تلگرامی مدیر ارسال نشد؛ لطفاً با مدیر تماس بگیرید."
    )
    send_message(
        chat_id,
        f"{customer_order_message(order)}\n{notification_status}",
        main_menu(),
    )


def is_admin_callback(callback, store_identifier="initial"):
    message = callback.get("message") or {}
    chat = message.get("chat") or {}
    user = callback.get("from") or {}
    try:
        store_admin = get_bot_store_admin(store_identifier)
    except (requests.RequestException, ValueError) as error:
        print(f"Admin store lookup failed ({type(error).__name__}); details omitted.")
        return False
    configured_chat_id = (
        store_admin.get("admin_chat_id")
        if store_admin and store_admin.get("admin_chat_id")
        else TELEGRAM_ADMIN_CHAT_ID if store_identifier == "initial" else ""
    )
    try:
        configured_admin_id = int(configured_chat_id)
    except (TypeError, ValueError):
        print(f"Admin order callback rejected: store admin is not configured ({store_identifier}).")
        return False

    if chat.get("type") != "private":
        print("Admin order callback rejected: callback chat is not private.")
        return False
    try:
        chat_id = int(chat.get("id"))
        user_id = int(user.get("id"))
    except (TypeError, ValueError):
        print("Admin order callback rejected: callback has invalid chat or user ID.")
        return False
    if chat_id != configured_admin_id:
        print(
            "Admin order callback rejected: private chat does not match "
            "configured admin."
        )
        return False
    if user_id != configured_admin_id:
        print(
            "Admin order callback rejected: sender does not match "
            "configured admin."
        )
        return False
    return True


def handle_admin_order_action(
    callback,
    action,
    order_id,
    callback_answered=False,
    store_identifier="initial",
):
    message = callback["message"]
    chat_id = message["chat"]["id"]
    message_id = message["message_id"]
    if not is_admin_callback(callback, store_identifier):
        if callback_answered:
            send_message(chat_id, "این دکمه فقط برای مدیر سفارش است.")
        else:
            answer_callback(callback["id"], "این دکمه فقط برای مدیر سفارش است.")
        return

    print(f"Admin order callback accepted: action={action} order_id={order_id}.")

    try:
        result = (
            process_bot_order_action(order_id, action)
            if store_identifier == "initial"
            else process_bot_order_action(order_id, action, store_identifier)
        )
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else "unknown"
        print(
            f"Admin order action failed (HTTP status: {status}); "
            "response details omitted."
        )
        send_message(
            chat_id,
            "عملیات سفارش در پایگاه داده انجام نشد. تنظیمات و migration تأیید را بررسی کنید.",
        )
        return
    except (requests.RequestException, ValueError, RuntimeError) as error:
        print(f"Admin order action failed ({type(error).__name__}); details omitted.")
        send_message(chat_id, "ارتباط با پایگاه داده ناموفق بود؛ عملیات سفارش انجام نشد.")
        return

    if not result.get("changed"):
        status = result.get("status")
        print(
            f"Admin order action made no change: order_id={result.get('id')} "
            f"status={status}."
        )
        status_text = {
            "approved": "این سفارش قبلاً تأیید شده است.",
            "rejected": "این سفارش قبلاً رد شده است.",
        }.get(status, "این سفارش دیگر در انتظار بررسی نیست.")
        if callback_answered:
            send_message(chat_id, status_text)
        else:
            answer_callback(callback["id"], status_text)
        return

    order_id = result["id"]
    customer_id = result.get("telegram_user_id")
    if action == "reject":
        if not callback_answered:
            answer_callback(callback["id"], "سفارش رد شد.")
        try:
            edit_message_text(
                chat_id,
                message_id,
                f"❌ سفارش #{persian_digits(order_id)} رد شد.",
                {"inline_keyboard": []},
            )
        except (requests.RequestException, RuntimeError) as error:
            print(
                f"Rejected order admin message edit failed "
                f"({type(error).__name__})."
            )
        try:
            send_message(
                customer_id,
                f"درخواست خرید شما با شمارهٔ #{persian_digits(order_id)} "
                "توسط مدیر تأیید نشد.",
                main_menu(),
            )
        except (requests.RequestException, RuntimeError) as error:
            print(
                f"Rejected order customer notification failed "
                f"({type(error).__name__})."
            )
            send_message(
                chat_id,
                "سفارش در سامانه رد شد، اما پیام رد به مشتری ارسال نشد.",
            )
        return

    if not callback_answered:
        answer_callback(callback["id"], "سفارش تأیید شد.")
    try:
        edit_message_text(
            chat_id,
            message_id,
            f"✅ سفارش #{persian_digits(order_id)} تایید شد.\n"
            "پیام پرداخت پس از بررسی خودکار ربات برای مشتری ارسال می‌شود.",
            {"inline_keyboard": []},
        )
    except (requests.RequestException, RuntimeError) as error:
        print(
            f"Approved order admin message edit failed "
            f"({type(error).__name__})."
        )


def handle_receipt_request(callback, order_id, store_identifier="initial"):
    message = callback.get("message") or {}
    chat = message.get("chat") or {}
    user = callback.get("from") or {}
    user_id = str(user.get("id") or "")
    if chat.get("type") != "private" or str(chat.get("id")) != user_id:
        answer_callback(callback["id"], "برای ارسال رسید، ربات را در گفت‌وگوی خصوصی باز کنید.")
        return

    try:
        if store_identifier == "initial":
            order = process_bot_order_action(order_id, "receipt")
        else:
            order = process_bot_order_action(order_id, "receipt", store_identifier)
    except (requests.RequestException, ValueError, RuntimeError) as error:
        print(f"Receipt order lookup failed ({type(error).__name__}); details omitted.")
        answer_callback(callback["id"], "دریافت سفارش ناموفق بود؛ کمی بعد دوباره تلاش کنید.")
        return

    if str(order.get("telegram_user_id")) != user_id:
        answer_callback(callback["id"], "این سفارش به حساب تلگرام شما تعلق ندارد.")
        return
    if order.get("status") not in {"approved", "payment_review"}:
        answer_callback(callback["id"], "رسید فقط برای سفارش تأییدشده پذیرفته می‌شود.")
        return

    awaiting_receipts[store_user_key(store_identifier, user_id)] = str(order_id)
    answer_callback(callback["id"], "رسید را به‌صورت عکس یا فایل ارسال کنید.")
    send_message(
        chat["id"],
        f"📤 لطفاً تصویر یا فایل رسید پرداخت سفارش "
        f"#{persian_digits(order_id)} را ارسال کنید.",
        {"inline_keyboard": [[{
            "text": "انصراف",
            "callback_data": "receipt:cancel",
        }]]},
    )


def handle_receipt_message(message):
    user = message.get("from") or {}
    user_id = str(user.get("id") or "")
    store_identifier = user_store(user_id)
    state_key = store_user_key(store_identifier, user_id)
    order_id = awaiting_receipts.get(state_key)
    if not order_id:
        return False
    chat_id = message.get("chat", {}).get("id")
    if not message.get("photo") and not message.get("document"):
        send_message(chat_id, "لطفاً رسید را به‌صورت عکس یا فایل ارسال کنید.")
        return True

    try:
        store_admin = get_bot_store_admin(store_identifier)
        admin_chat_id = (
            store_admin.get("admin_chat_id")
            if store_admin and store_admin.get("admin_chat_id")
            else TELEGRAM_ADMIN_CHAT_ID if store_identifier == "initial" else None
        )
        if not admin_chat_id:
            raise RuntimeError("Store admin is not configured.")
        forward_message(
            admin_chat_id,
            chat_id,
            message["message_id"],
            caption=(
                f"رسید سفارش #{persian_digits(order_id)} | "
                f"شناسه تلگرام مشتری: {user_id}"
            ),
        )
    except (requests.RequestException, RuntimeError) as error:
        print(
            f"Payment receipt delivery failed ({type(error).__name__}); "
            "receipt remains pending for retry."
        )
        send_message(chat_id, "ارسال رسید ناموفق بود؛ لطفاً کمی بعد دوباره ارسال کنید.")
        return True

    awaiting_receipts.pop(state_key, None)
    try:
        if store_identifier == "initial":
            process_bot_order_action(int(order_id), "payment_review")
        else:
            process_bot_order_action(int(order_id), "payment_review", store_identifier)
    except (requests.RequestException, ValueError, RuntimeError) as error:
        print(
            f"Payment review status update failed ({type(error).__name__}); "
            "receipt was delivered to admin."
        )
        send_message(
            admin_chat_id,
            f"⚠️ وضعیت سفارش #{persian_digits(order_id)} در سامانه به‌روزرسانی نشد؛ "
            "رسید را دستی بررسی کنید.",
        )
    customer_name = " ".join(
        filter(None, [user.get("first_name"), user.get("last_name")])
    ) or "مشتری تلگرام"
    username_line = (
        f"\nنام کاربری: @{user['username']}"
        if user.get("username")
        else ""
    )
    try:
        send_message(
            admin_chat_id,
            f"📥 رسید پرداخت سفارش #{persian_digits(order_id)}\n"
            f"مشتری: {customer_name}\n"
            f"شناسه تلگرام: {user_id}{username_line}",
        )
    except (requests.RequestException, RuntimeError) as error:
        print(
            f"Receipt context notification failed ({type(error).__name__}); "
            "receipt copy was delivered to admin."
        )
    send_message(
        chat_id,
        f"رسید سفارش #{persian_digits(order_id)} برای مدیر ارسال شد. "
        "وضعیت پرداخت تا بررسی مدیر تأییدشده نیست؛ ارسال رسید به‌تنهایی تأیید واریز محسوب نمی‌شود.",
        main_menu(),
    )
    return True


def handle_address_message(message):
    user = message.get("from") or {}
    chat = message.get("chat") or {}
    user_id = str(user.get("id") or "")
    text = message.get("text")
    if (
        not user_id
        or chat.get("type") != "private"
        or str(chat.get("id")) != user_id
        or not isinstance(text, str)
        or text.lstrip().startswith("/")
    ):
        return False

    address = text.strip()
    try:
        store_identifier = active_stores.get(user_id)
        result = (
            save_bot_order_address(user_id, address)
            if store_identifier is None
            else save_bot_order_address(user_id, address, store_identifier)
        )
    except (requests.RequestException, ValueError, RuntimeError) as error:
        print(
            f"Order delivery address save failed "
            f"({supabase_error_description(error)})."
        )
        send_message(
            chat["id"],
            "ذخیرهٔ آدرس ناموفق بود؛ لطفاً کمی بعد دوباره ارسال کنید.",
        )
        return True

    if not result.get("found"):
        return False
    if not result.get("saved"):
        send_message(
            chat["id"],
            "لطفاً آدرس دقیق را با جزئیات بیشتری بفرستید (۱۰ تا ۱۰۰۰ نویسه).",
        )
        return True

    order_id = result["id"]
    store_identifier = result.get("store_identifier") or active_stores.get(user_id)
    if store_identifier is None:
        store_identifier = "initial"
    if not isinstance(store_identifier, str):
        send_message(chat["id"], "فروشگاه سفارش در دسترس نیست؛ با مدیر تماس بگیرید.")
        return True
    active_stores[user_id] = store_identifier
    customer_name = " ".join(
        filter(None, [user.get("first_name"), user.get("last_name")])
    ) or str(result.get("customer_name") or "مشتری تلگرام")
    username_line = (
        f"\nنام کاربری: @{user['username']}"
        if user.get("username")
        else ""
    )
    try:
        store_admin = get_bot_store_admin(store_identifier)
    except (requests.RequestException, ValueError) as error:
        print(f"Store admin lookup failed ({type(error).__name__}); details omitted.")
        store_admin = None
    admin_chat_id = (
        store_admin.get("admin_chat_id")
        if store_admin and store_admin.get("admin_chat_id")
        else TELEGRAM_ADMIN_CHAT_ID if store_identifier == "initial" else None
    )
    if not admin_chat_id:
        send_message(
            chat["id"],
            f"آدرس سفارش #{persian_digits(order_id)} ذخیره شد، اما مدیر فروشگاه پیکربندی نشده است.",
            main_menu(),
        )
        return True
    try:
        send_message(
            admin_chat_id,
            f"📍 آدرس ارسال سفارش #{persian_digits(order_id)}\n"
            f"مشتری: {customer_name}\n"
            f"شناسه تلگرام: {user_id}{username_line}\n\n"
            f"آدرس:\n{result['delivery_address']}",
        )
    except (requests.RequestException, RuntimeError) as error:
        print(
            f"Order delivery address admin notification failed "
            f"({type(error).__name__}); address remains saved in the order."
        )
        send_message(
            chat["id"],
            f"آدرس سفارش #{persian_digits(order_id)} ذخیره شد، "
            "اما ارسال اعلان به مدیر ناموفق بود؛ لطفاً با مدیر تماس بگیرید.",
            main_menu(),
        )
    else:
        send_message(
            chat["id"],
            f"آدرس سفارش #{persian_digits(order_id)} ثبت شد و برای مدیر ارسال شد.",
            main_menu(),
        )
    return True


def handle_callback(callback):
    callback_id = callback["id"]
    callback_data = str(callback.get("data") or "")
    message = callback.get("message")
    user = callback.get("from") or {}
    if not message or not user.get("id"):
        answer_callback(callback_id)
        return

    chat_id = message["chat"]["id"]
    user_id = str(user["id"])

    callback_store_identifier = user_store(user_id)
    if callback_data.startswith("order:"):
        parts = callback_data.split(":")
        if len(parts) == 4 and parts[1] in {"approve", "reject", "receipt"}:
            action = parts[1]
            callback_store_identifier = parts[2]
            try:
                order_id = int(parts[3])
                if order_id <= 0:
                    raise ValueError
            except ValueError:
                answer_callback(callback_id, "شناسهٔ سفارش معتبر نیست.")
                return
            print(
                f"Order callback received: action={action} "
                f"order_id={order_id}."
            )
            if action == "receipt":
                handle_receipt_request(callback, order_id, callback_store_identifier)
                return
            answer_callback(callback_id, "در حال بررسی سفارش...")
            handle_admin_order_action(
                callback,
                action,
                order_id,
                callback_answered=True,
                store_identifier=callback_store_identifier,
            )
            return
        if len(parts) == 3 and parts[1] in {"approve", "reject", "receipt"}:
            try:
                order_id = int(parts[2])
                if order_id <= 0:
                    raise ValueError
            except ValueError:
                answer_callback(callback_id, "شناسهٔ سفارش معتبر نیست.")
                return
            if parts[1] in {"approve", "reject"}:
                answer_callback(callback_id, "در حال بررسی سفارش...")
                handle_admin_order_action(
                    callback,
                    parts[1],
                    order_id,
                    callback_answered=True,
                )
                return
            print(f"Receipt callback received: order_id={order_id}.")
            handle_receipt_request(callback, order_id, callback_store_identifier)
            return

    if callback_data == "receipt:cancel":
        awaiting_receipts.pop(store_user_key(callback_store_identifier, user_id), None)
        answer_callback(callback_id, "ارسال رسید لغو شد.")
        send_message(chat_id, "ارسال رسید لغو شد.", main_menu())
        return

    answer_callback(callback_id)

    if callback_data in {"home", "back_home"}:
        send_message(
            chat_id,
            "💍 به فروشگاه تشریفات آژو خوش آمدید.\n"
            "──────────────\n"
            "برای دیدن خدمات، قیمت‌ها و ثبت سفارش یکی از گزینه‌ها را انتخاب کنید.",
            main_menu(),
        )
        return
    if callback_data == "noop":
        return
    cart_key = store_user_key(callback_store_identifier, user_id)
    if callback_data == "cart" and not carts.get(cart_key):
        send_message(chat_id, "سبد خرید شما خالی است.", main_menu())
        return

    products = catalog_or_notify(chat_id, callback_store_identifier)
    if products is None:
        return

    if callback_data == "categories":
        send_categories(chat_id, products)
    elif callback_data in {"new_order", "show_products"}:
        send_products(chat_id, user_id, products)
    elif callback_data.startswith("category:"):
        group = callback_data.partition(":")[2]
        if group not in {"sale", "rent"}:
            send_message(chat_id, "دستهٔ انتخاب‌شده معتبر نیست.", main_menu())
        else:
            send_products(chat_id, user_id, products, group=group)
    elif callback_data.startswith("detail:"):
        try:
            _, product_id, group, page_text = callback_data.split(":", 3)
            page = int(page_text)
            if page < 0 or group not in {"all", "sale", "rent"}:
                raise ValueError
        except ValueError:
            send_message(chat_id, "گزینهٔ انتخاب‌شده معتبر نیست.", main_menu())
            return
        product = next(
            (item for item in products if str(item.get("id")) == product_id),
            None,
        )
        if product is None:
            send_message(
                chat_id,
                "این خدمت دیگر در فهرست موجود نیست. لطفاً فهرست را تازه کنید.",
                {"inline_keyboard": [[{
                    "text": "🔙 بازگشت به فهرست",
                    "callback_data": f"products:{group}:{page}",
                }]]},
            )
            return
        send_product_details(chat_id, product, group, page)
    elif callback_data.startswith("products:"):
        try:
            _, group, page_text = callback_data.split(":", 2)
            page = int(page_text)
            if page < 0 or group not in {"all", "sale", "rent"}:
                raise ValueError
        except ValueError:
            send_message(chat_id, "صفحهٔ انتخاب‌شده معتبر نیست.", main_menu())
        else:
            send_products(
                chat_id,
                user_id,
                products,
                group=None if group == "all" else group,
                page=page,
            )
    elif callback_data.startswith("add:"):
        parts = callback_data.split(":")
        product_id = parts[1] if len(parts) > 1 else ""
        if not any(str(item.get("id")) == product_id for item in products):
            send_message(chat_id, "این محصول دیگر در فهرست موجود نیست.", main_menu())
            return
        user_cart = carts.setdefault(cart_key, {})
        user_cart[product_id] = min(
            user_cart.get(product_id, 0) + 1,
            MAX_CART_QUANTITY,
        )
        group = parts[2] if len(parts) > 2 else "all"
        try:
            page = int(parts[3]) if len(parts) > 3 else 0
            if page < 0 or group not in {"all", "sale", "rent"}:
                raise ValueError
        except ValueError:
            group, page = "all", 0
        send_products(
            chat_id,
            user_id,
            products,
            group=None if group == "all" else group,
            page=page,
        )
    elif callback_data.startswith("remove:"):
        product_id = callback_data.partition(":")[2]
        user_cart = carts.get(cart_key, {})
        quantity = user_cart.get(product_id, 0)
        if quantity > 1:
            user_cart[product_id] = quantity - 1
        else:
            user_cart.pop(product_id, None)
        if not user_cart:
            carts.pop(cart_key, None)
        send_cart(chat_id, user_id, products, callback_store_identifier)
    elif callback_data == "cart":
        send_cart(chat_id, user_id, products, callback_store_identifier)
    elif callback_data == "checkout":
        submit_order(chat_id, user, products, callback_store_identifier)


def validate_settings():
    required = {
        "TELEGRAM_BOT_TOKEN": TELEGRAM_TOKEN,
        "TELEGRAM_ADMIN_CHAT_ID": TELEGRAM_ADMIN_CHAT_ID,
        "SUPABASE_URL": SUPABASE_URL,
        "SUPABASE_ANON_KEY": SUPABASE_KEY,
    }
    missing = [name for name, value in required.items() if not value]
    if missing:
        raise RuntimeError(
            "Required settings missing from .env: " + ", ".join(missing)
        )

    try:
        supabase_url = urlsplit(SUPABASE_URL)
        valid_origin = (
            supabase_url.scheme == "https"
            and bool(supabase_url.hostname)
            and not supabase_url.query
            and not supabase_url.fragment
        )
        has_extra_path = bool(supabase_url.path.strip("/"))
    except ValueError:
        valid_origin = False
        has_extra_path = False
    if not valid_origin or has_extra_path:
        raise RuntimeError(
            "SUPABASE_URL must contain only the HTTPS Project URL origin "
            "from Supabase Dashboard > Project Settings > API; remove any "
            "path such as /rest/v1."
        )
    try:
        int(TELEGRAM_ADMIN_CHAT_ID)
    except ValueError as error:
        raise RuntimeError("TELEGRAM_ADMIN_CHAT_ID must be a numeric Telegram chat ID.") from error


def main():
    validate_settings()
    offset = 0
    next_reminder_check = 0
    print("Telegram catalog bot is ready.")
    if not ORDER_APPROVAL_SECRET:
        print(
            "TELEGRAM_ORDER_APPROVAL_SECRET is not configured; "
            "admin order actions are unavailable."
        )
    if not TELEGRAM_REMINDER_SECRET:
        print(
            "TELEGRAM_REMINDER_SECRET is not configured; "
            "event reminders are unavailable."
        )
    process_pending_payment_notifications()

    while True:
        try:
            response = requests.get(
                f"{TELEGRAM_URL}/getUpdates",
                params={"offset": offset, "timeout": 30},
                timeout=35,
            )
            response.raise_for_status()
            result = response.json()
            if not result.get("ok"):
                raise RuntimeError("Telegram getUpdates failed.")

            for update in result.get("result", []):
                offset = update["update_id"] + 1
                if "callback_query" in update:
                    handle_callback(update["callback_query"])
                    continue

                message = update.get("message")
                if not message:
                    continue
                if handle_telegram_reminder_link(message):
                    continue
                if handle_start_message(message):
                    continue
                if handle_address_message(message):
                    continue
                if handle_receipt_message(message):
                    continue
                if not message.get("text"):
                    continue
                chat_id = message["chat"]["id"]
                text = message["text"].strip()
                if text.startswith("/cancel"):
                    user_id = str(message.get("from", {}).get("id"))
                    carts.pop(store_user_key(user_store(user_id), user_id), None)
                    send_message(chat_id, "سبد خرید شما پاک شد.", main_menu())

            process_pending_payment_notifications()
            if time.monotonic() >= next_reminder_check:
                process_pending_telegram_event_reminders()
                process_pending_custom_telegram_event_reminders()
                process_pending_telegram_workspace_task_reminders()
                next_reminder_check = time.monotonic() + 60

        except requests.HTTPError as error:
            status = (
                error.response.status_code
                if error.response is not None
                else "unknown"
            )
            description = telegram_error_description(error.response)
            if description:
                print(
                    f"Bot request failed (HTTP status: {status}): "
                    f"{description}"
                )
            else:
                print(
                    f"Bot request failed (HTTP status: {status}); "
                    "details omitted."
                )
            time.sleep(3)
        except (requests.RequestException, ValueError, KeyError, RuntimeError) as error:
            print(f"Bot request failed ({type(error).__name__}); details omitted.")
            time.sleep(3)
        except KeyboardInterrupt:
            print("Telegram catalog bot stopped.")
            return


if __name__ == "__main__":
    main()
