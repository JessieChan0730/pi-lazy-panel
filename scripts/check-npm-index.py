#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""检测一个 npm 包是否已进入 npm 搜索索引，以及是否落在 pi.dev/packages 的抓取窗口内。

背景：
  1. npm 的 registry 元数据 和 搜索索引 是两套独立系统：
     - registry 元数据：`npm install` / `pi install` 走这条，发布后立即可用。
     - 搜索索引 (registry.npmjs.org/-/v1/search)：新包 / 新版本往往要延迟一段
       时间才进得去，历史上还有漏索引的已知问题。
  2. pi 的 package gallery (https://pi.dev/packages) 靠定时抓取
     `/-/v1/search?text=keywords:pi-package` 维护目录，但 npm 搜索 API 限制
     `from <= 5000`（配合 `size=250` 最多只能抓到前 5,250 个包，超过会回绕）。
     当带 `pi-package` 标签的包超过 5,250 个时，即使包已经进了 npm 搜索索引，
     只要在 `keywords:pi-package` 排序中掉出前 5,250 位，pi.dev 目录就会搜不到
     （详见 https://github.com/earendil-works/pi/issues/7885）。

用法：
  python scripts/check-npm-index.py                     # 运行后按提示输入包名
  python scripts/check-npm-index.py pi-lazy-panel       # 直接带包名检测（含 5000 窗口扫描）
  python scripts/check-npm-index.py --fast pi-lazy-panel  # 跳过 keywords:pi-package 分页扫描
"""

import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REGISTRY = "https://registry.npmjs.org"
SEARCH = "https://registry.npmjs.org/-/v1/search"
TIMEOUT = 15

PI_KEYWORD = "pi-package"
PAGE_SIZE = 250
MAX_FROM = 5000
PAGE_DELAY_SEC = 0.35
MAX_RETRIES = 3


def http_get_json(url, retries=MAX_RETRIES):
    """GET 一个 URL 并解析为 JSON；遇到 429 自动退避重试。返回 (data, err)。"""
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, headers={"User-Agent": "check-npm-index/1.1"})
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8")), None
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None, "404"
            if e.code == 429 and attempt < retries:
                retry_after = e.headers.get("Retry-After")
                try:
                    wait = max(1.0, float(retry_after)) if retry_after else 2.0 * (2**attempt)
                except ValueError:
                    wait = 2.0 * (2**attempt)
                time.sleep(min(wait, 15.0))
                continue
            return None, "HTTP {}".format(e.code)
        except Exception as e:  # 网络异常 / 解析异常
            return None, str(e)
    return None, "HTTP 429"


def in_registry(name):
    """查 registry 元数据端点，判断包是否已发布；返回 (是否存在, 最新版本, keywords 列表)。"""
    url = REGISTRY + "/" + urllib.parse.quote(name, safe="@/")
    data, err = http_get_json(url)
    if err == "404":
        return False, None, []
    if err:
        return None, None, []
    latest = (data.get("dist-tags") or {}).get("latest")
    ver_meta = (data.get("versions") or {}).get(latest) or {}
    keywords = ver_meta.get("keywords") or []
    return True, latest, keywords


def in_search_index(name):
    """在搜索索引里按包名精确查找；返回 (是否命中, 错误信息)。"""
    url = SEARCH + "?" + urllib.parse.urlencode({"text": name, "size": PAGE_SIZE})
    data, err = http_get_json(url)
    if err:
        return None, err
    for obj in data.get("objects", []):
        if obj.get("package", {}).get("name") == name:
            return True, None
    return False, None


def in_pi_keyword_window(name):
    """扫描 keywords:pi-package 的 from=0..5000 窗口，判断是否被 npm 分页上限截断。

    返回 (rank, total, scanned, err)：
      - rank: 命中时的 1-based 排名，未命中为 None
      - total: npm 报告的 keywords:pi-package 总数
      - scanned: 实际扫描到的结果条数
      - err: 失败时的错误文案，否则为 None
    """
    offsets = list(range(0, MAX_FROM + 1, PAGE_SIZE))
    total_pages = len(offsets)
    total = 0
    scanned = 0
    is_tty = sys.stdout.isatty()

    def clear_progress():
        if is_tty:
            sys.stdout.write("\r" + " " * 64 + "\r")
            sys.stdout.flush()

    for page_idx, offset in enumerate(offsets, start=1):
        if page_idx > 1:
            time.sleep(PAGE_DELAY_SEC)
        if is_tty:
            sys.stdout.write(
                "\r正在扫描 keywords:{} 窗口 ({}/{})...".format(
                    PI_KEYWORD, page_idx, total_pages
                )
            )
            sys.stdout.flush()

        url = SEARCH + "?" + urllib.parse.urlencode(
            {
                "text": "keywords:" + PI_KEYWORD,
                "size": PAGE_SIZE,
                "from": offset,
            }
        )
        data, err = http_get_json(url)
        if err:
            clear_progress()
            return None, total, scanned, "from={} 查询失败 ({})".format(offset, err)

        total = data.get("total", total)
        objs = data.get("objects") or []
        for i, obj in enumerate(objs):
            if obj.get("package", {}).get("name") == name:
                clear_progress()
                return offset + i + 1, total, scanned + i + 1, None
        scanned += len(objs)
        if len(objs) < PAGE_SIZE:
            break

    clear_progress()
    return None, total, scanned, None


def check(name, scan_window=True):
    name = name.strip()
    if not name:
        print("未输入包名。")
        return
    print("正在检测: {} ...\n".format(name))

    published, latest, keywords = in_registry(name)
    has_pi_keyword = PI_KEYWORD in keywords
    indexed, err = in_search_index(name)

    if err:
        print("搜索索引查询失败: {}".format(err))
        return

    if published is True:
        print("registry 元数据     : 已发布 (latest = {})".format(latest))
        print(
            "pi-package keyword  : {}".format(
                "已声明 ✓" if has_pi_keyword else "未声明 ✗"
            )
        )
    elif published is False:
        print("registry 元数据     : 未找到（未发布 / 包名拼写有误）")
    else:
        print("registry 元数据     : 查询失败")

    print("npm 搜索索引(按包名): {}".format("已收录 ✓" if indexed else "未收录 ✗"))

    rank = None
    total = 0
    scanned = 0
    win_err = None
    checked_window = False

    if scan_window and published is True and has_pi_keyword and indexed:
        checked_window = True
        rank, total, scanned, win_err = in_pi_keyword_window(name)
        if win_err:
            print("pi 抓取窗口(<=5250) : 检测失败 ({})".format(win_err))
        elif rank is not None:
            print(
                "pi 抓取窗口(<=5250) : 命中 ✓ (第 {} / {} 位，生态总数 {})".format(
                    rank, MAX_FROM + PAGE_SIZE, total
                )
            )
        else:
            print(
                "pi 抓取窗口(<=5250) : 未命中 ✗ (已扫 {} 条，生态总数 {})".format(
                    scanned, total
                )
            )

    print()

    if published is False:
        print("=> 包在 registry 里都找不到，先确认是否发布成功、包名是否正确。")
    elif not indexed:
        print(
            "=> 已发布但还没进 npm 搜索索引：能 install，但 gallery 暂不会显示。稍后再试或发个 patch 版本催一下。"
        )
    elif published is True and not has_pi_keyword:
        print(
            "=> 已进 npm 搜索索引，但 package.json 的 keywords 里缺少 '{}'，pi.dev/packages 不会收录。".format(
                PI_KEYWORD
            )
        )
    elif not checked_window:
        print("=> 已进入 npm 搜索索引（已跳过 keywords:pi-package 抓取窗口扫描）。")
    elif win_err:
        print("=> 已进 npm 搜索索引，但扫描 keywords:pi-package 窗口失败，请稍后重试。")
    elif rank is not None:
        print(
            "=> 已进 npm 搜索索引且在 keywords:{} 前 {} 名内，pi.dev/packages 目录应可搜到。".format(
                PI_KEYWORD, MAX_FROM + PAGE_SIZE
            )
        )
    else:
        print(
            "=> 已进 npm 搜索索引，但已被 keywords:{} 的 from <= {} 分页上限截断（当前共 {} 个包，排在前 {} 名之外）。".format(
                PI_KEYWORD, MAX_FROM, total, MAX_FROM + PAGE_SIZE
            )
        )
        print(
            "   这是 pi.dev/packages 的已知问题 (earendil-works/pi#7885)：目录搜索会搜不到，"
        )
        print(
            "   但 `pi install npm:{0}` 和详情页直链 https://pi.dev/packages/{0} 仍正常可用。".format(
                name
            )
        )


def main():
    args = sys.argv[1:]
    scan_window = True
    if "--fast" in args:
        scan_window = False
        args = [a for a in args if a != "--fast"]

    if args:
        check(" ".join(args), scan_window=scan_window)
        return
    try:
        name = input("请输入要检测的 npm 包名: ")
    except (EOFError, KeyboardInterrupt):
        print()
        return
    check(name, scan_window=scan_window)


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    main()
