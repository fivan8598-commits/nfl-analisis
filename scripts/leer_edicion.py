"""Consulta una edición en español publicada en Niftl solo NFL."""
import json
import os
import re
import secrets
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from redactar_noticias import (JsonHTTP, MAX_SUMMARY_BYTES, PLAIN_LINE, RequestFailure, SiteAPI, StopWork,
                               json_bytes, news_article_identity, publication_context, word_count)

PUBLIC_FIELDS = ('titleEs', 'source', 'sourceUrl', 'publishedAt', 'summarizedAt',
                 'sourceWords', 'translatedWords', 'summaryWords')
CERTIFICATE = re.compile(r'-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]{1,80}\r?\n)+-----END CERTIFICATE-----', re.ASCII)
OWNER = 'fivan8598-commits'

def lookup_url(event):
    inputs = event.get('inputs') if isinstance(event, dict) else None
    if not isinstance(inputs, dict) or inputs.get('destino') != 'solo-nfl' or inputs.get('editorial'):
        raise ValueError('Indica el destino solo-nfl y usa únicamente el campo leer_edicion.')
    url = inputs.get('leer_edicion')
    news_article_identity(url)
    return url


def audit_edition(site, url):
    edition = site.read_summary(url)
    title, source, paragraphs = (edition.get(key) for key in ('titleEs', 'source', 'paragraphs'))
    fields = (title, source)
    if (any(not isinstance(field, str) or not field.strip() or len(field) > 300 or PLAIN_LINE.search(field) for field in fields)
            or not isinstance(paragraphs, list) or not 1 <= len(paragraphs) <= 180
            or any(not isinstance(p, str) or not p.strip() or PLAIN_LINE.search(p) for p in paragraphs)):
        raise RequestFailure('Edición publicada', 'faltan el titular, los párrafos en español o la fuente')
    published_at = publication_context(edition.get('publishedAt'))
    summarized_at = publication_context(edition.get('summarizedAt'))
    if not summarized_at and not published_at:
        raise RequestFailure('Edición publicada', 'falta el corte verificable de la edición')
    counts = {key: edition.get(key) for key in ('sourceWords', 'translatedWords', 'summaryWords')}
    if (any(type(counts[key]) is not int or counts[key] <= 0 for key in ('sourceWords','summaryWords'))
            or counts['summaryWords'] != word_count(' '.join(paragraphs))
            or counts['translatedWords'] is not None and (type(counts['translatedWords']) is not int or counts['translatedWords'] <= 0)):
        raise RequestFailure('Edición publicada', 'los recuentos de la edición son inválidos')
    return {'status': 'ready', 'language': 'es', 'sourceLanguage': edition.get('sourceLanguage'),
            'titleEs': title, 'paragraphs': paragraphs, 'source': source, 'sourceUrl': edition['sourceUrl'],
            'publishedAt': published_at, 'summarizedAt': summarized_at, **counts}


def read_certificate(event):
    pem = event['inputs'].get('certificado_lectura', '')
    if pem == '':
        return None
    if not isinstance(pem, str) or len(pem) > 16_384 or not CERTIFICATE.fullmatch(pem.strip()):
        raise ValueError('Indica únicamente un certificado público X.509 PEM válido.')
    if (os.environ.get('GITHUB_REPOSITORY', '').casefold() != f'{OWNER}/nfl-analisis'
            or any(os.environ.get(key, '').casefold() != OWNER for key in ('GITHUB_ACTOR', 'GITHUB_TRIGGERING_ACTOR'))):
        raise ValueError('La consulta cifrada está reservada al propietario del repositorio.')
    return (pem.strip() + '\n').encode('ascii')


def encrypt_edition(edition, certificate):
    payload = json_bytes(edition)
    if len(payload) > MAX_SUMMARY_BYTES:
        raise ValueError('La edición supera el límite para una consulta cifrada.')
    try:
        with TemporaryDirectory(prefix='niftl-cert-') as directory:
            path = Path(directory) / 'destinatario.pem'
            path.write_bytes(certificate)
            encrypted = subprocess.run(
                ['openssl', 'cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', '-recip', str(path)],
                input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10, shell=False,
            ).stdout
    except (OSError, subprocess.SubprocessError):
        raise RequestFailure('Edición cifrada', 'OpenSSL no pudo cifrar la edición para el certificado indicado') from None
    if not encrypted or len(encrypted) > MAX_SUMMARY_BYTES + 16_384:
        raise RequestFailure('Edición cifrada', 'el cifrado no produjo una edición dentro del límite')
    return encrypted


def write_audit(edition):
    token = secrets.token_hex(24) if os.environ.get('GITHUB_ACTIONS') == 'true' else None
    if token:
        print(f'::stop-commands::{token}')
    print(json.dumps({key: edition[key] for key in PUBLIC_FIELDS if key in edition}, ensure_ascii=False, indent=2))
    if token:
        print(f'::{token}::')


def main():
    try:
        event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text(encoding='utf-8'))
        url = lookup_url(event)
        certificate = read_certificate(event)
        edition = audit_edition(SiteAPI(JsonHTTP(45)), url)
        if certificate is not None:
            encrypted = encrypt_edition(edition, certificate)
            with (Path(os.environ['RUNNER_TEMP']) / 'niftl-edicion.cms').open('xb') as artifact:
                artifact.write(encrypted)
        write_audit(edition)
        return 0
    except (RequestFailure, ValueError) as error:
        print(str(error), file=sys.stderr)
    except (KeyError, OSError, StopWork):
        print('No se pudo leer la edición publicada dentro de los recursos disponibles.', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
