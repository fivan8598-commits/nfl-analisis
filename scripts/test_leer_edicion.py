import json
import subprocess
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import urlencode

from leer_edicion import PUBLIC_FIELDS, audit_edition, encrypt_edition, lookup_url, main, read_certificate, write_audit
from redactar_noticias import JsonHTTP, RequestFailure, SOLO_NFL, SiteAPI, confirm_summary, news_article_identity


ARTICLE = 'https://www.espn.com/nfl/story/_/id/50727080/seahawks-signing-veteran-joe-mixon-practice-squad'
RECEIPT = {'status': 'ready', 'language': 'es', 'sourceLanguage': 'en', 'titleEs': 'Seattle suma a un veterano',
           'paragraphs': ['El club anunció el movimiento después de conocer una baja en el equipo.'],
           'sourceUrl': ARTICLE, 'source': 'ESPN', 'publishedAt': '2026-12-09T00:00:00Z',
           'summarizedAt': '2026-12-09T01:00:00Z', 'sourceWords': 35, 'translatedWords': 28, 'summaryWords': 13}
OWNER_ENV = {'GITHUB_REPOSITORY': 'fivan8598-commits/nfl-analisis', 'GITHUB_ACTOR': 'fivan8598-commits',
             'GITHUB_TRIGGERING_ACTOR': 'fivan8598-commits'}
READ_INPUTS = {'destino': 'solo-nfl', 'leer_edicion': ARTICLE, 'editorial': ''}


class EditionReadTests(unittest.TestCase):
    def site(self, result=RECEIPT):
        site = SiteAPI.__new__(SiteAPI)
        site.root = SOLO_NFL
        site.http = Mock()
        site.http.request.return_value = result
        site.bearer = Mock(return_value='fixture-token')
        return site

    def test_audit_reads_only_the_published_edition_and_keeps_an_explicit_response_shape(self):
        site = self.site({**RECEIPT, 'original': ['Texto de prueba reservado.'], 'fingerprint': 'private'})
        result = audit_edition(site, ARTICLE)
        self.assertEqual(result, RECEIPT)
        site.http.request.assert_called_once_with('/api/noticias/resumen',
                                                 SOLO_NFL + '/api/noticias/resumen?' + urlencode({'url': ARTICLE}),
                                                 bearer='fixture-token', method='GET', payload=None, expected_status=200)

    def test_noncanonical_and_external_inputs_stop_before_contacting_either_site(self):
        invalid = [
            'https://example.test/nfl/news/story',
            ARTICLE + '?next=https://example.test',
            ARTICLE + '#',
            ARTICLE.replace('https://', 'http://'),
            ARTICLE.replace('espn.com', 'espn.com.example.test'),
            ARTICLE.replace('espn.com', 'example.test@www.espn.com'),
            ARTICLE.replace('espn.com', 'espn.com:443'),
            ARTICLE.replace('/nfl/', '/nfl/%2f/'),
            ARTICLE.replace('/nfl/', '/nfl/%2e%2e/'),
            'https://www.espn.com/nfl/odds/_/gameId/401873108',
        ]
        for url in invalid:
            with self.subTest(url=url):
                site = self.site()
                with self.assertRaises(ValueError):
                    site.read_summary(url)
                site.http.request.assert_not_called()
                site.bearer.assert_not_called()
        site = self.site()
        site.root = 'https://example.test'
        with self.assertRaisesRegex(ValueError, 'solo-nfl'):
            site.read_summary(ARTICLE)
        site.http.request.assert_not_called()

    def test_only_one_canonical_article_identity_can_satisfy_the_readback(self):
        alias = ARTICLE.replace('www.espn.com', 'espn.com').rsplit('/',1)[0]
        self.assertEqual(news_article_identity(alias), news_article_identity(ARTICLE))
        self.assertEqual(self.site({**RECEIPT, 'sourceUrl': alias}).read_summary(ARTICLE)['sourceUrl'], alias)
        for updates in ({'status': 'unavailable'}, {'status': 'processing'}, {'language': 'en'},
                        {'sourceUrl': ARTICLE.replace('50727080','50727081')},
                        {'sourceUrl': ARTICLE.replace('www.espn.com','espndeportes.espn.com')}, {'sourceUrl': 'https://example.test'}):
            with self.subTest(updates=updates):
                with self.assertRaises(RequestFailure):
                    self.site({**RECEIPT, **updates}).read_summary(ARTICLE)

    def test_unknown_article_does_not_trigger_a_lookup_of_the_original(self):
        site = self.site()
        site.http.request.side_effect = RequestFailure('/api/noticias/resumen', 'HTTP 404', 404)
        with self.assertRaisesRegex(RequestFailure, 'HTTP 404'):
            audit_edition(site, ARTICLE)
        self.assertEqual(site.http.request.call_count, 1)
        self.assertEqual(site.http.request.call_args.args[0], '/api/noticias/resumen')

    def test_no_body_is_used_for_a_non_200_result_and_redirects_stay_blocked(self):
        http = JsonHTTP(5)
        response = Mock(status=202)
        http.opener = MagicMock()
        http.opener.open.return_value.__enter__.return_value = response
        with self.assertRaisesRegex(RequestFailure, 'HTTP 202'):
            http.request('Lectura', SOLO_NFL + '/api/noticias/resumen', expected_status=200)
        response.read.assert_not_called()
        http = JsonHTTP(5)
        handler = next(item for item in http.opener.handlers if item.__class__.__name__ == 'NoRedirects')
        self.assertIsNone(handler.redirect_request(None, None, 302, 'Found', {}, 'https://example.test'))

    def test_dispatch_requires_only_a_read_url_and_explicit_standalone_target(self):
        expected = {'inputs': {'destino': 'solo-nfl', 'leer_edicion': ARTICLE, 'editorial': ''}}
        self.assertEqual(lookup_url(expected), ARTICLE)
        for changes in ({'destino': 'tribuna'}, {'editorial': '{}'}, {'leer_edicion': ''}):
            with self.subTest(changes=changes):
                with self.assertRaises(ValueError):
                    lookup_url({'inputs': {**expected['inputs'], **changes}})

    def test_audit_output_is_metadata_even_if_article_text_looks_like_a_workflow_command(self):
        article = {**RECEIPT, 'paragraphs': ['::error::texto de prueba reservado']}
        public = {key: article[key] for key in PUBLIC_FIELDS}
        with patch.dict('os.environ', {'GITHUB_ACTIONS': ''}):
            stdout = StringIO()
            with redirect_stdout(stdout):
                write_audit(article)
            self.assertEqual(json.loads(stdout.getvalue()), public)
            self.assertNotIn(article['paragraphs'][0], stdout.getvalue())
        with patch.dict('os.environ', {'GITHUB_ACTIONS': 'true'}):
            stdout = StringIO()
            with redirect_stdout(stdout):
                write_audit(article)
            lines = stdout.getvalue().splitlines()
            token = lines[0].partition('::stop-commands::')[2]
            self.assertRegex(token, r'^[a-f0-9]{48}$')
            self.assertEqual(lines[-1], f'::{token}::')
            self.assertEqual(json.loads('\n'.join(lines[1:-1])), public)
            self.assertNotIn(article['paragraphs'][0], stdout.getvalue())

    def test_certificate_input_is_single_public_pem_and_requires_owner_on_retries(self):
        pem = '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n'
        with patch.dict('os.environ', OWNER_ENV):
            self.assertIsNone(read_certificate({'inputs': READ_INPUTS}))
            self.assertEqual(read_certificate({'inputs': {**READ_INPUTS, 'certificado_lectura': pem}}), pem.encode())
            for invalid in (pem + pem, '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----', 'x' * 16_385, True):
                with self.subTest(invalid_length=len(str(invalid))):
                    with self.assertRaisesRegex(ValueError, 'certificado público'):
                        read_certificate({'inputs': {**READ_INPUTS, 'certificado_lectura': invalid}})
        for key in OWNER_ENV:
            with self.subTest(key=key), patch.dict('os.environ', {**OWNER_ENV, key: 'otro'}):
                with self.assertRaisesRegex(ValueError, 'propietario'):
                    read_certificate({'inputs': {**READ_INPUTS, 'certificado_lectura': pem}})

    def test_public_default_creates_no_artifact_and_ciphertext_round_trips_only_for_recipient(self):
        with TemporaryDirectory() as temp, patch('leer_edicion.SiteAPI') as site:
            root = Path(temp)
            path = root / 'event.json'
            artifact = root / 'niftl-edicion.cms'
            site.return_value.read_summary.return_value = RECEIPT
            path.write_text(json.dumps({'inputs': READ_INPUTS}), encoding='utf-8')
            stdout = StringIO()
            with patch.dict('os.environ', {**OWNER_ENV, 'GITHUB_EVENT_PATH': str(path), 'RUNNER_TEMP': temp,
                                          'GITHUB_ACTIONS': ''}), redirect_stdout(stdout):
                self.assertEqual(main(), 0)
            self.assertFalse(artifact.exists())
            self.assertEqual(json.loads(stdout.getvalue()), {key: RECEIPT[key] for key in PUBLIC_FIELDS})

            certs = []
            for name in ('destinatario', 'otro'):
                key = root / f'{name}.key'
                cert = root / f'{name}.pem'
                subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                                '-keyout', str(key), '-out', str(cert), '-days', '1', '-subj', f'/CN={name}'],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=10, shell=False)
                certs.append((cert, key))
            certificate = certs[0][0].read_text(encoding='ascii')
            path.write_text(json.dumps({'inputs': {**READ_INPUTS, 'certificado_lectura': certificate}}), encoding='utf-8')
            encrypted_stdout = StringIO()
            with patch.dict('os.environ', {**OWNER_ENV, 'GITHUB_EVENT_PATH': str(path), 'RUNNER_TEMP': temp,
                                          'GITHUB_ACTIONS': ''}), redirect_stdout(encrypted_stdout):
                self.assertEqual(main(), 0)
            self.assertEqual(encrypted_stdout.getvalue(), stdout.getvalue())
            ciphertext = artifact.read_bytes()
            self.assertNotIn(RECEIPT['paragraphs'][0].encode(), ciphertext)
            structure = subprocess.run(['openssl', 'cms', '-cmsout', '-print', '-inform', 'DER'], input=ciphertext,
                                       capture_output=True, check=True, timeout=10, shell=False).stdout
            self.assertIn(b'id-smime-ct-authEnvelopedData', structure)
            self.assertIn(b'aes-256-gcm', structure)

            def decrypt(data, keys):
                cert, key = keys
                return subprocess.run(['openssl', 'cms', '-decrypt', '-binary', '-inform', 'DER',
                                       '-recip', str(cert), '-inkey', str(key)], input=data,
                                      capture_output=True, timeout=10, shell=False)

            result = decrypt(ciphertext, certs[0])
            self.assertEqual(result.returncode, 0)
            self.assertTrue(json.loads(result.stdout) == RECEIPT)
            self.assertNotEqual(decrypt(ciphertext, certs[1]).returncode, 0)
            tampered = bytearray(ciphertext)
            tampered[-1] ^= 1
            self.assertNotEqual(decrypt(bytes(tampered), certs[0]).returncode, 0)

    def test_certificate_failure_never_falls_back_to_plaintext_and_is_bounded(self):
        with patch('leer_edicion.subprocess.run', side_effect=subprocess.TimeoutExpired('openssl', 10)) as run:
            with self.assertRaisesRegex(RequestFailure, 'OpenSSL no pudo cifrar'):
                encrypt_edition(RECEIPT, b'fixture')
        command = run.call_args.args[0]
        self.assertEqual(command[:7], ['openssl', 'cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER'])
        self.assertFalse(run.call_args.kwargs['shell'])
        self.assertEqual(run.call_args.kwargs['timeout'], 10)
        with self.assertRaisesRegex(ValueError, 'supera el límite'):
            encrypt_edition({**RECEIPT, 'paragraphs': ['x' * 350_001]}, b'fixture')

    def test_exact_publication_readback_compares_text_counts_and_source_without_reading_original(self):
        site = Mock()
        site.read_summary.return_value = RECEIPT
        args = (site, ARTICLE, RECEIPT, RECEIPT['paragraphs'], 35, 28, RECEIPT['titleEs'])
        self.assertEqual(len(RECEIPT['paragraphs'][0].split()), RECEIPT['summaryWords'])
        confirm_summary(*args, read_summary=True)
        site.read_summary.assert_called_once_with(ARTICLE)
        for updates in ({'titleEs': 'Otro titular'}, {'paragraphs': ['Otro resumen']},
                        {'translatedWords': 29}, {'sourceWords': 34}, {'summaryWords': 12},
                        {'source': 'Otra fuente'}, {'sourceUrl': ARTICLE + '/otro'},
                        {'summarizedAt': '2026-12-09T02:00:00Z'}):
            with self.subTest(updates=updates):
                site.read_summary.return_value = {**RECEIPT, **updates}
                with self.assertRaisesRegex(RequestFailure, 'edición publicada difiere'):
                    confirm_summary(*args, read_summary=True)
        site.original.assert_not_called()
        site.publish.assert_not_called()
