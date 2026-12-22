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
    catalog_targets: str = ""
    catalog_timeout_ms: int = 5_000
    catalog_max_pages: int = 10
    catalog_max_response_bytes: int = 1_048_576

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


settings = Settings()
