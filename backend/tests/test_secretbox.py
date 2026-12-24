import pytest

from test_lens.shared.secretbox import decrypt_secret, encrypt_secret


def test_encrypt_and_decrypt_roundtrip() -> None:
    token = encrypt_secret("alice-password-1")
    assert token.startswith("v1:")
    assert decrypt_secret(token) == "alice-password-1"


def test_same_plaintext_encrypts_to_different_tokens() -> None:
    first = encrypt_secret("alice-password-1")
    second = encrypt_secret("alice-password-1")
    assert first != second
    assert decrypt_secret(first) == "alice-password-1"
    assert decrypt_secret(second) == "alice-password-1"


def test_missing_or_invalid_key_raises_without_leaking_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.config import settings
    from test_lens.shared.secretbox import SecretBoxError

    password = "alice-password-secret"
    for bad_key in ("", "not-base64", "c2hvcnQ"):
        monkeypatch.setattr(settings, "app_encryption_key", bad_key)
        with pytest.raises(SecretBoxError) as exc:
            encrypt_secret(password)
        assert password not in str(exc.value)
        if bad_key:
            assert bad_key not in str(exc.value)


def test_tampered_malformed_or_wrong_key_ciphertext_raises_without_leaking(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64

    from test_lens.config import settings
    from test_lens.shared.secretbox import SecretBoxError

    token = encrypt_secret("alice-password-1")
    raw = bytearray(base64.urlsafe_b64decode(token.removeprefix("v1:")))
    raw[-1] ^= 0x01
    tampered = "v1:" + base64.urlsafe_b64encode(bytes(raw)).decode()

    for bad in (tampered, "v2:abc", "v1:not-base64", "v1:"):
        with pytest.raises(SecretBoxError) as exc:
            decrypt_secret(bad)
        assert "alice-password-1" not in str(exc.value)
        assert settings.app_encryption_key not in str(exc.value)

    monkeypatch.setattr(
        settings,
        "app_encryption_key",
        base64.urlsafe_b64encode(b"fedcba9876543210fedcba9876543210").decode(),
    )
    with pytest.raises(SecretBoxError) as exc:
        decrypt_secret(token)
    assert "alice-password-1" not in str(exc.value)
