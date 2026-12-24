from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=("../.env", ".env"), env_file_encoding="utf-8", extra="ignore"
    )

    log_level: str = "INFO"
    cors_origins: str = "http://localhost:5173"

    database_url: str = "postgresql+asyncpg://test_lens:test_lens@localhost:5433/test_lens"
    redis_url: str = "redis://localhost:6379/0"

    s3_endpoint: str = "http://localhost:9100"
    s3_public_endpoint: str = "http://localhost:9100"
    s3_region: str = "us-east-1"
    s3_access_key_id: str = "testlens"
    s3_secret_access_key: str = "testlens-secret"
    s3_bucket: str = "test-lens"

    # runtime parameters
    data_dir: str = "/data"
    worker_slots: int = 4
    poll_ms: int = 500
    lease_ms: int = 30_000
    heartbeat_ms: int = 10_000
    worker_heartbeat_timeout_ms: int = 30_000
    trial_timeout_ms: int = 180_000
    cancel_grace_ms: int = 10_000
    max_body_bytes: int = 8_388_608
    min_free_bytes: int = 1_073_741_824
    # 旧目标配置变量：仅由 import_config.py（make import-config）一次性导入读取，运行时不再使用。
    catalog_targets: str = ""
    catalog_timeout_ms: int = 5_000
    catalog_max_pages: int = 10
    catalog_max_response_bytes: int = 1_048_576

    # identity and target authorization
    # 敏感字段加密密钥：32 字节 URL-safe Base64
    app_encryption_key: str = ""
    session_cookie_name: str = "test_lens_session"
    session_cookie_secure: bool = True
    session_ttl_ms: int = 12 * 60 * 60 * 1000
    cli_session_ttl_ms: int = 24 * 60 * 60 * 1000
    login_max_failures: int = 5
    login_failure_window_ms: int = 15 * 60 * 1000
    # 旧目标配置变量：仅由 import_config.py（make import-config）一次性导入读取，运行时不再使用。
    browser_targets: str = ""
    # 旧自动登录凭据映射（JSON 对象：credential_ref -> {username, password}），仅导入使用。
    browser_login_credentials: str = ""
    hosted_browser_enabled: bool = False
    test_lens_isolated_test_mode: bool = False

    # private hosted browser executor (not exposed to target pages)
    browser_executor_url: str = "http://127.0.0.1:8090"
    browser_executor_token: str = ""
    browser_max_sessions: int = Field(default=1, ge=1)
    browser_executor_bind: str = "127.0.0.1"
    browser_executor_port: int = 8090
    browser_control_subnet: str = "172.30.240.0/24"
    browser_egress_subnet: str = "172.30.241.0/24"
    browser_executor_control_ip: str = "172.30.240.10"
    browser_testsite_ip: str = "172.30.241.20"
    browser_testsite_port: int = 18081
    browser_verify_timeout_ms: int = 60_000
    # 手动登录接管：等待上限、单次控制有效期与断线重连宽限
    browser_login_wait_timeout_ms: int = 120_000
    browser_login_control_timeout_ms: int = 60_000
    browser_login_reconnect_grace_ms: int = 15_000

    # 在线证据（脱敏截图）在对象存储中的保留期限；到期后记录保留但截图不可回读
    evidence_retention_days: int = 30

    # 服务端智能探索的兼容 OpenAI 模型接口（仅 Worker/后端持有，不下发页面或执行器）
    exploration_default_max_steps: int = 20
    exploration_default_max_model_calls: int = 24
    exploration_default_auto_duration_ms: int = 150_000
    exploration_default_total_duration_ms: int = 270_000
    exploration_hard_deadline_ms: int = 290_000
    exploration_model_base_url: str = ""
    exploration_model_name: str = ""
    exploration_model_api_key: str = ""
    exploration_model_timeout_ms: int = 30_000
    exploration_model_max_response_bytes: int = 131_072
    exploration_question_wait_timeout_ms: int = 120_000

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


settings = Settings()
