"""Issue one private IPv4 server certificate. The CA key never leaves memory."""

import argparse
from datetime import datetime, timedelta, timezone
from ipaddress import IPv4Address, IPv4Network
import os
from pathlib import Path
import secrets

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID


def lan_address(value):
    address = IPv4Address(value)
    if not any(address in IPv4Network(network) for network in (
        "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
    )):
        raise argparse.ArgumentTypeError("Expected an RFC 1918 IPv4 address")
    return address


def common_name(value):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, value)])


def issue(address):
    now = datetime.now(timezone.utc)
    root_key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    server_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    issuer = common_name("Household LAN Root " + secrets.token_hex(4))

    def builder(subject, public_key, ca):
        usage = x509.KeyUsage(
            digital_signature=not ca, content_commitment=False,
            key_encipherment=not ca, data_encipherment=False,
            key_agreement=False, key_cert_sign=ca, crl_sign=ca,
            encipher_only=False, decipher_only=False,
        )
        return (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .serial_number(x509.random_serial_number())
            .public_key(public_key)
            .not_valid_before(now - timedelta(minutes=5))
            .not_valid_after(now + timedelta(days=400 if ca else 365))
            .add_extension(x509.BasicConstraints(ca=ca, path_length=0 if ca else None), critical=True)
            .add_extension(usage, critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(public_key), critical=False)
            .add_extension(
                x509.AuthorityKeyIdentifier.from_issuer_public_key(root_key.public_key()),
                critical=False,
            )
        )

    root = builder(issuer, root_key.public_key(), True).sign(root_key, hashes.SHA256())
    server = (
        builder(common_name(str(address)), server_key.public_key(), False)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(address)]), critical=False)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(root_key, hashes.SHA256())
    )
    return root, server, server_key


def write_new(path, data):
    def private_file(name, flags):
        return os.open(name, flags, mode=0o600)

    with open(path, "xb", opener=private_file) as output:
        output.write(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ip", type=lan_address, required=True)
    parser.add_argument("--out", type=Path, required=True, help="New directory inside an existing private folder")
    args = parser.parse_args()
    try:
        args.out.mkdir(mode=0o700)
        root, server, key = issue(args.ip)
        pem = serialization.Encoding.PEM
        write_new(args.out / "server-key.pem", key.private_bytes(
            pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
        ))
        write_new(args.out / "server.pem", server.public_bytes(pem))
        write_new(args.out / "ca.pem", root.public_bytes(pem))
        write_new(args.out / "household-lan.cer", root.public_bytes(serialization.Encoding.DER))
    except FileExistsError:
        parser.error("Output already exists. Refusing to overwrite credentials.")
    except OSError as error:
        parser.error(str(error))
    print("Root CA SHA256", root.fingerprint(hashes.SHA256()).hex(":").upper())
    print("Server certificate expires", server.not_valid_after_utc.isoformat())


if __name__ == "__main__":
    main()
