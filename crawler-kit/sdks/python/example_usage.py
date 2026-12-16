"""CrawlerKit Python 用法示例：投递任务 → 收事件 → 拿结果。"""
import json
import sys

from crawlerkit import RemoteClient, CrawlerError


def main(base: str = "http://127.0.0.1:7788", token: str = "dev-token") -> None:
    ck = RemoteClient(base, token=token, tenant="demo")

    print("health:", json.dumps(ck.health(), ensure_ascii=False)[:200])
    print("sites:", [s["siteKey"] for s in ck.sites()])

    try:
        job = ck.submit([
            {
                "url": "https://example.com/",
                "extract": [{"name": "title", "kind": {"type": "css", "expr": "h1"}}],
            }
        ])
        print("job:", job.job_id)
        for ev in job.events(timeout=30):
            print("  event:", json.dumps(ev, ensure_ascii=False)[:200])
    except CrawlerError as e:
        print("error:", e, file=sys.stderr)


if __name__ == "__main__":
    main(*sys.argv[1:3])
