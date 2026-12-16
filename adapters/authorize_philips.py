"""Interactive, user-initiated authorization. The web service never calls this."""

import asyncio
from getpass import getpass, GetPassWarning
import os
from pathlib import Path
import sys
import warnings

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "home-assistant" / "custom_components" / "household_philips_water"))
from api import PhilipsWaterApi, normalize_phone
from aiohttp import ClientSession, DummyCookieJar


async def authorize(api, folder):
    # A separate new directory per grant avoids overwriting the last working
    # token. On Windows mkdir(0700) requires Python 3.13 or later.
    if not folder.is_absolute() or folder.exists() or not folder.parent.is_dir():
        raise ValueError("invalid destination")
    if os.name == "nt" and sys.version_info < (3, 13):
        raise ValueError("use Python 3.13+ for secure directory creation on Windows")
    phone = normalize_phone(getpass("输入飞利浦水健康账号的手机号（隐藏输入） "))
    if input("独立登录可能使现有授权失效。确认发送一条验证码短信请输入 YES ") != "YES":
        return False
    folder.mkdir(mode=0o700)
    await api.async_request_sms(phone)
    code = getpass("输入本次短信验证码（隐藏输入） ")
    token = await api.async_verify_sms(phone, code)
    if len(token) > 8192:
        raise ValueError("invalid grant")
    fd = os.open(folder / "philips.token", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as output:
        output.write(token)
    return True


async def main():
    warnings.simplefilter("error", GetPassWarning)
    if not sys.stdin.isatty() or len(sys.argv) != 2:
        raise ValueError("requires a terminal and a destination")
    async with ClientSession(cookie_jar=DummyCookieJar()) as session:
        return await authorize(PhilipsWaterApi(session), Path(sys.argv[1]))


if __name__ == "__main__":
    try:
        saved = asyncio.run(main())
    except (Exception, KeyboardInterrupt):
        sys.exit("未完成授权。请核对终端、新目录、Python 版本、厂商连接及登录信息。")
    print("已将厂商授权保存到新目录下的 philips.token。" if saved else "已取消。")
