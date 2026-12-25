import json
import os
from pathlib import Path
from typing import Any

# 单元测试不连接外部分布式服务；显式隔离配置，避免本机 .env 影响测试。
os.environ["BROWSER_TARGETS"] = "[]"
os.environ["BROWSER_LOGIN_CREDENTIALS"] = ""
os.environ["HOSTED_BROWSER_ENABLED"] = "false"
os.environ["EXPLORATION_MODEL_BASE_URL"] = ""
os.environ["EXPLORATION_MODEL_NAME"] = ""
os.environ["EXPLORATION_MODEL_API_KEY"] = ""
os.environ["CATALOG_TARGETS"] = ""
os.environ["APP_ENCRYPTION_KEY"] = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"


def fixture(name: str) -> Any:
    return json.loads((FIXTURES_DIR / f"{name}.json").read_text(encoding="utf-8"))
