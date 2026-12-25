import json

import pytest

from test_lens.catalog import target_service
from test_lens.catalog.targets import parse_catalog_targets
from test_lens.shared.errors import ApiError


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
