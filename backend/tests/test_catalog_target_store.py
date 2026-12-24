import json

import pytest

from test_lens.catalog import target_service
from test_lens.catalog.targets import CatalogTargetConfig, parse_catalog_targets
from test_lens.shared.errors import ApiError


def catalog_config() -> CatalogTargetConfig:
    return CatalogTargetConfig.model_validate(
        {
            "base_url": "https://catalog.example.org",
            "systems": ["sample-system", "deploy-system"],
        }
    )


def test_validate_catalog_target_payload_reports_fields() -> None:
    with pytest.raises(ApiError) as bad_url:
        target_service.validate_catalog_target_payload(
            {"base_url": "ftp://example.org", "systems": ["sample-system"]}
        )
    assert (bad_url.value.status_code, bad_url.value.code, bad_url.value.field) == (
        422,
        "VALIDATION_ERROR",
        "base_url",
    )

    with pytest.raises(ApiError) as bad_system:
        target_service.validate_catalog_target_payload(
            {"base_url": "https://example.org", "systems": ["sample-system", "1bad"]}
        )
    assert (bad_system.value.status_code, bad_system.value.code, bad_system.value.field) == (
        422,
        "VALIDATION_ERROR",
        "systems.1",
    )

    with pytest.raises(ApiError) as empty_systems:
        target_service.validate_catalog_target_payload(
            {"base_url": "https://example.org", "systems": []}
        )
    assert (empty_systems.value.status_code, empty_systems.value.code) == (
        422,
        "VALIDATION_ERROR",
    )
    assert empty_systems.value.field == "systems"


def test_parse_catalog_targets_json() -> None:
    assert parse_catalog_targets("") == {}
    parsed = parse_catalog_targets(
        json.dumps(
            {
                "bld_001": {
                    "base_url": "https://catalog.example.org/",
                    "systems": ["sample-system", "sample-system"],
                }
            }
        )
    )
    assert parsed["bld_001"].base_url == "https://catalog.example.org"
    assert parsed["bld_001"].systems == ["sample-system"]

    for bad in ("{", "[]", json.dumps({"bld_001": {"url": "https://example.org"}})):
        with pytest.raises(ValueError):
            parse_catalog_targets(bad)


async def test_create_and_get_catalog_target() -> None:
    config = catalog_config()
    created = await target_service.create_catalog_target("bld_001", config)
    assert created.build_id == "bld_001"
    assert created.base_url == "https://catalog.example.org"
    assert created.systems == ["sample-system", "deploy-system"]
    assert created.created_ms > 0
    assert created.updated_ms == created.created_ms

    assert await target_service.get_catalog_target_config("bld_001") == created
    assert await target_service.get_catalog_target_config("bld_missing") is None
    assert await target_service.list_catalog_targets() == [created]


async def test_update_and_delete_catalog_target() -> None:
    created = await target_service.create_catalog_target("bld_001", catalog_config())
    replacement = CatalogTargetConfig.model_validate(
        {"base_url": "http://127.0.0.1:8080/", "systems": ["sample-system"]}
    )

    updated = await target_service.update_catalog_target("bld_001", replacement)
    assert updated.build_id == "bld_001"
    assert updated.base_url == "http://127.0.0.1:8080"
    assert updated.systems == ["sample-system"]
    assert updated.created_ms == created.created_ms
    assert updated.updated_ms >= created.updated_ms
    assert await target_service.get_catalog_target_config("bld_001") == updated

    await target_service.delete_catalog_target("bld_001")
    assert await target_service.get_catalog_target_config("bld_001") is None
    assert await target_service.list_catalog_targets() == []

    with pytest.raises(ApiError) as deleted:
        await target_service.delete_catalog_target("bld_001")
    assert (deleted.value.status_code, deleted.value.code) == (404, "NOT_FOUND")

    with pytest.raises(ApiError) as missing:
        await target_service.update_catalog_target("bld_missing", replacement)
    assert (missing.value.status_code, missing.value.code) == (404, "NOT_FOUND")


async def test_create_duplicate_catalog_target_conflicts() -> None:
    config = catalog_config()
    await target_service.create_catalog_target("bld_001", config)
    with pytest.raises(ApiError) as exc:
        await target_service.create_catalog_target("bld_001", config)
    assert (exc.value.status_code, exc.value.code, exc.value.field) == (
        409,
        "CATALOG_TARGET_EXISTS",
        "build_id",
    )

    with pytest.raises(ApiError) as invalid:
        await target_service.create_catalog_target("1bad", config)
    assert (invalid.value.status_code, invalid.value.code, invalid.value.field) == (
        422,
        "VALIDATION_ERROR",
        "build_id",
    )


async def test_resolve_catalog_target(monkeypatch: pytest.MonkeyPatch) -> None:
    from test_lens.config import settings
    from test_lens.execution.adapters.catalog import CatalogTarget

    await target_service.create_catalog_target("bld_001", catalog_config())
    monkeypatch.setattr(settings, "catalog_timeout_ms", 1234)
    monkeypatch.setattr(settings, "catalog_max_pages", 3)
    monkeypatch.setattr(settings, "catalog_max_response_bytes", 5678)

    resolved = await target_service.resolve_catalog_target("bld_001")
    assert resolved == CatalogTarget(
        base_url="https://catalog.example.org",
        systems=("sample-system", "deploy-system"),
        timeout_ms=1234,
        max_pages=3,
        max_response_bytes=5678,
    )
    assert await target_service.resolve_catalog_target("bld_missing") is None


async def test_seed_catalog_targets_helper() -> None:
    from conftest import seed_catalog_targets

    seeded = await seed_catalog_targets(
        {
            "bld_001": {
                "base_url": "https://catalog.example.org",
                "systems": ["sample-system", "deploy-system"],
            }
        }
    )
    assert [item.build_id for item in seeded] == ["bld_001"]
    assert await target_service.get_catalog_target_config("bld_001") == seeded[0]
