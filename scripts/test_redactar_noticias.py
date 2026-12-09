import math
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from types import SimpleNamespace
from unittest.mock import Mock, patch

import redactar_noticias as editorial


ORIGINAL = [
    'The coach said on Wednesday that the receiver would miss the next game with an ankle injury. '
    'He planned to evaluate the injury again after the game. The club did not set a date for his return.',
    'Rookie Mateo Vega took most of the snaps with the starters during practice. '
    'The coordinator said the team would divide the work among the other receivers and decide who would start before kickoff.',
]
TRANSLATED = [
    'El entrenador explicó el miércoles que el receptor se perdería el siguiente partido debido a una lesión en el tobillo. '
    'Tenía previsto someter al jugador a una nueva evaluación una vez terminado ese encuentro. '
    'Por su parte, el club no fijó una fecha para que el futbolista pudiera volver a jugar.',
    'El novato Mateo Vega participó en la mayoría de las jugadas con el grupo de titulares durante la sesión de entrenamiento. '
    'El coordinador afirmó que el conjunto repartiría el trabajo entre los demás receptores y que resolvería quién empezaría el partido antes de la patada inicial.',
]
DRAFTS = [
    'La lesión de tobillo dejaría al receptor fuera del próximo encuentro, según el entrenador. El club evaluaría su evolución después del juego y mantiene abierto el regreso.',
    'Mateo Vega encabezó las repeticiones con los titulares. El coordinador prevé repartir el trabajo entre varios receptores y definir la titularidad antes del juego.',
]
TITLE = 'Receiver expected to miss next game'
TITLE_ES = 'El receptor se perdería el próximo partido'
ARGS = SimpleNamespace(corrections=1)

DATED_SOURCE = (
    'Mara posts holiday recipes and shares her partner’s feedback.\n'
    'Dec. 1: Cocoa biscuits\nMara’s rating: 9.1\n'
    'Dec. 2: Walnut bread\nMara’s rating: Excellent, but disliked the chopped nuts.\n'
    'Dec. 6: Lemon wafers\nMara’s rating: N/A\nLemon wafers reached the Arden Stadium press box.\n'
    'Dec. 8: Shortbread stars\nMara’s rating: N/A'
)
DATED_TRANSLATION = (
    '1 de dic: Galletas de cacao\nCalificación de Mara: 9.1\n'
    '2 de dic: Pan de nuez\nCalificación de Mara: Excelente, pero no le gustaron las nueces troceadas.\n'
    '6 de dic: Barquillos de limón\nCalificación de Mara: N/A\nLlegaron al palco del estadio Arden.\n'
    '8 de dic: Estrellas de mantequilla\nCalificación de Mara: N/A'
)


class EditorialTest(unittest.TestCase):
    def test_review_cannot_approve_one_rating_or_transfer_another_items_place_and_date(self):
        paragraphs = [
            'Mara solo calificó una receta, sus galletas de cacao, con una puntuación de 9.1. '
            'Dijo que el pan de nuez le encantó durante la entrega en el estadio Arden el 6 de diciembre.'
        ]
        request = {'texto_original': DATED_SOURCE, 'texto_en_espanol': DATED_TRANSLATION, 'comprueba_continuidad': True}
        with patch.object(editorial, 'model_json', return_value={'verdict':'ok'}) as model:
            with self.assertRaisesRegex(editorial.InvalidDraft, 'conteo exclusivo o un vínculo'):
                editorial.review_fragment(None, ARGS, paragraphs, request, confirm=True)
        audit = model.call_args.args[4]
        self.assertEqual([row['linea'] for row in audit['limites_de_elementos']], [2, 4, 6, 9])
        self.assertEqual([(issue['id'], issue['tipo']) for issue in audit['vinculos_a_corroborar']],
                         [(1, 'conteo exclusivo'), (2, 'contexto de otro elemento')])

    def test_counts_numeric_rating_separately_and_keeps_location_with_its_own_item(self):
        paragraphs = [
            'Mara solo calificó una receta con una nota numérica: las galletas de cacao, con 9.1. '
            'El pan de nuez le pareció excelente, aunque dejó claro que no le gustaron las nueces troceadas. '
            'Los barquillos de limón del 6 de diciembre llegaron al palco del estadio Arden.'
        ]
        request = {'texto_original': DATED_SOURCE, 'texto_en_espanol': DATED_TRANSLATION}
        with patch.object(editorial, 'model_json', return_value={'verdict':'ok'}) as model:
            self.assertEqual(editorial.review_fragment(None, ARGS, paragraphs, request), paragraphs)
        self.assertNotIn('vinculos_a_corroborar', model.call_args.args[4])
        items = editorial.dated_items(DATED_SOURCE)
        self.assertEqual(editorial.review_item_links([(0, 'Mara solo calificó una receta de pan.')], items, DATED_TRANSLATION), [])
        wrong = editorial.review_item_links([(0, 'Mara dio al pan de nuez una calificación de 9.1.')], items, DATED_TRANSLATION)
        self.assertEqual([issue['tipo'] for issue in wrong], ['puntuación de otro elemento'])

    def test_unstructured_articles_keep_the_existing_reviewer_contract(self):
        with patch.object(editorial, 'model_json', return_value={'verdict':'ok'}) as model:
            self.assertEqual(editorial.review_fragment(None, ARGS, DRAFTS, {'texto_original': ' '.join(ORIGINAL)}), DRAFTS)
        self.assertNotIn('limites_de_elementos', model.call_args.args[4])
        self.assertNotIn('vinculos_a_corroborar', model.call_args.args[4])

    def test_an_affiliation_cannot_introduce_a_team_absent_from_the_article(self):
        summary = ['Wilfork y Harrison, parte de la defensa de los Vikingos, quedaron fuera de la votación.']
        with self.assertRaisesRegex(editorial.InvalidDraft, 'afiliación'):
            editorial.check_club_affiliations(summary, 'Neither Rodney Harrison nor Vince Wilfork advanced.', 'Hall of Fame')
        editorial.check_club_affiliations(['Sigue en la defensa de los Vikingos.'], 'Minnesota Vikings confirmed his role.', 'Roster')
        editorial.check_club_affiliations(['Juega para los Acereros.'], 'Pittsburgh confirmó la contratación.', 'Fichaje')

    def test_full_attribution_can_stay_in_an_intermediate_fact(self):
        context = 'El club tomará una decisión tras revisar las pruebas del jugador y su evolución durante los dos entrenamientos anteriores al partido.'
        fact = {'sujeto': 'El club', 'hecho': 'Reevaluación del receptor', 'contexto': context}
        self.assertGreater(len(context.split()), 18)
        self.assertEqual(editorial.clean_facts([fact]), [fact])

    def test_facts_are_extracted_after_translation_and_the_draft_cannot_see_the_body(self):
        facts = [{'sujeto': 'El entrenador', 'hecho': 'Ausencia prevista del receptor',
                  'contexto': 'Lesión de tobillo. Reevaluación tras el partido.'}]
        calls = []
        args = SimpleNamespace(corrections=1, draft_from_facts=True)

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append(stage)
            if stage == 'Extracción de hechos':
                self.assertEqual(data['texto_en_espanol'], TRANSLATED[0])
                self.assertNotIn('texto_original', data)
                self.assertEqual(opts['schema']['required'], ['fichas'])
                return {'fichas': facts}
            if stage == 'Modelo local':
                self.assertEqual(data['fichas'], facts)
                self.assertNotIn('texto_en_espanol', data)
                self.assertNotIn('texto_original', data)
                return {'paragraphs': [DRAFTS[0]]}
            self.assertEqual(data['texto_original'], ORIGINAL[0])
            return {'verdict': 'ok'}

        with patch.object(editorial, 'model_json', model):
            actual = editorial.model_draft(None, args, TITLE_ES, TRANSLATED[0], ORIGINAL[0],
                                           len(TRANSLATED[0].split()), 1, 1, None)
        self.assertEqual(actual, [DRAFTS[0]])
        self.assertEqual(calls, ['Extracción de hechos', 'Modelo local', 'Revisión editorial'])

    def test_invalid_fact_is_rejected_before_drafting(self):
        args = SimpleNamespace(corrections=1, draft_from_facts=True)
        with patch.object(editorial, 'model_json', return_value={'fichas': [{'sujeto': 'Entrenador', 'hecho': ' '}]}) as model:
            with self.assertRaisesRegex(editorial.InvalidDraft, 'ficha incompleta'):
                editorial.model_draft(None, args, TITLE_ES, TRANSLATED[0], ORIGINAL[0],
                                      len(TRANSLATED[0].split()), 1, 1, None)
        self.assertEqual(model.call_count, 1)

    def test_facts_that_reproduce_the_source_are_reformulated_before_drafting(self):
        text = TRANSLATED[0]
        raw = {'sujeto': 'El entrenador explicó el miércoles', 'hecho': 'que el receptor se perdería',
               'contexto': 'el siguiente partido debido a una lesión en el tobillo'}
        distilled = {'sujeto': 'Receptor', 'hecho': 'Ausencia por lesión de tobillo',
                     'contexto': 'Anuncio del entrenador el miércoles'}
        request = {'texto_en_espanol': text, 'titular_de_referencia': TITLE_ES, 'palabras_objetivo': 30}
        with patch.object(editorial, 'model_json', side_effect=[{'fichas': [raw]}, {'fichas': [distilled]}]) as model:
            self.assertEqual(editorial.extract_facts(None, ARGS, request), [distilled])
        self.assertEqual(model.call_args.args[2], 'Reformulación de fichas')
        self.assertNotIn('texto_en_espanol', model.call_args.args[4])
        with patch.object(editorial, 'model_json', return_value={'fichas': [raw]}):
            with self.assertRaisesRegex(editorial.InvalidDraft, 'pasajes literales'):
                editorial.extract_facts(None, ARGS, request)

    def test_fact_schema_caps_output_and_reports_truncation_at_the_correct_stage(self):
        fact = {'sujeto': 'El receptor', 'hecho': 'Fuera por lesión', 'contexto': 'Comunicado del entrenador'}
        request = {'texto_en_espanol': TRANSLATED[0], 'palabras_objetivo': 294}
        with patch.object(editorial, 'model_json', return_value={'fichas': [fact]}) as model:
            self.assertEqual(editorial.extract_facts(None, ARGS, request), [fact])
        schema = model.call_args.kwargs['schema']['properties']['fichas']
        self.assertEqual((schema['minItems'], schema['maxItems']), (1, 15))
        self.assertGreater(model.call_args.args[5], 15 * 70)
        args = SimpleNamespace(model_url=editorial.DEFAULT_MODEL, model_name='niftl', model_timeout=40)
        http = SimpleNamespace(request=lambda *a, **kw: {'choices': [{'finish_reason': 'length', 'message': {'content': '{"fichas": ['}}]})
        with self.assertRaisesRegex(editorial.InvalidDraft, 'Extracción de hechos.*cerrar el JSON'):
            editorial.extract_facts(http, args, request)

    def test_fact_extraction_retries_one_transient_failure_without_relaxing_validation(self):
        fact = {'sujeto': 'El receptor', 'hecho': 'Fuera por lesión',
                'contexto': 'Comunicado del entrenador'}
        request = {'texto_en_espanol': TRANSLATED[0], 'palabras_objetivo': 30}
        transient = editorial.RequestFailure('Extracción de hechos', 'servicio inaccesible o tiempo agotado')
        with patch.object(editorial, 'model_json', side_effect=[transient, {'fichas': [fact]}]) as model:
            self.assertEqual(editorial.extract_facts(None, ARGS, request), [fact])
        self.assertEqual([call.args[2] for call in model.call_args_list],
                         ['Extracción de hechos', 'Extracción de hechos (reintento)'])
        self.assertEqual(model.call_args_list[0].kwargs['schema'], model.call_args_list[1].kwargs['schema'])

        permanent = editorial.RequestFailure('Extracción de hechos', 'HTTP 400', 400)
        with patch.object(editorial, 'model_json', side_effect=permanent) as model:
            with self.assertRaises(editorial.RequestFailure):
                editorial.extract_facts(None, ARGS, request)
        self.assertEqual(model.call_count, 1)

    def test_fact_extraction_retries_truncated_large_output_with_a_smaller_schema(self):
        fact = {'sujeto': 'El receptor', 'hecho': 'Fuera por lesión',
                'contexto': 'Comunicado del entrenador'}
        request = {'texto_en_espanol': TRANSLATED[0], 'palabras_objetivo': 294}
        truncated = editorial.InvalidDraft('Extracción de hechos: el modelo agotó el espacio antes de cerrar el JSON.')
        with patch.object(editorial, 'model_json', side_effect=[truncated, {'fichas': [fact]}]) as model:
            self.assertEqual(editorial.extract_facts(None, ARGS, request), [fact])
        first, retry = model.call_args_list
        self.assertEqual(first.args[4]['cantidad_maxima'], 15)
        self.assertEqual(first.kwargs['schema']['properties']['fichas']['maxItems'], 15)
        self.assertEqual(first.kwargs['schema']['properties']['fichas']['items']['properties']['hecho']['maxLength'], 140)
        self.assertEqual(retry.args[2], 'Extracción de hechos (reintento)')
        self.assertEqual(retry.args[4]['cantidad_maxima'], 5)
        self.assertEqual(retry.kwargs['schema']['properties']['fichas']['maxItems'], 5)
        self.assertLess(retry.args[5], first.args[5])

    def test_short_fact_based_draft_gets_targeted_nonliteral_expansion_and_review(self):
        fact = {'sujeto': 'El receptor', 'hecho': 'Fuera por lesión', 'contexto': 'Comunicado del entrenador'}
        first = next(editorial.draft_sentences(DRAFTS[0]))
        calls = []
        args = SimpleNamespace(corrections=1, draft_from_facts=True)

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append(stage)
            if stage == 'Extracción de hechos':
                return {'fichas': [fact]}
            if stage == 'Revisión editorial':
                return {'verdict': 'ok'}
            if data.get('borrador_para_ajustar'):
                self.assertEqual(data['borrador_para_ajustar'], [first])
                self.assertIn('Agrega', data['ajuste_de_longitud'])
                self.assertNotIn('texto_en_espanol', data)
                return {'paragraphs': [DRAFTS[0]]}
            return {'paragraphs': [first]}

        with patch.object(editorial, 'model_json', model):
            actual = editorial.model_draft(None, args, TITLE_ES, TRANSLATED[0], ORIGINAL[0],
                                          len(TRANSLATED[0].split()), 1, 1, None)
        self.assertEqual(actual, [DRAFTS[0]])
        self.assertEqual(calls, ['Extracción de hechos', 'Modelo local', 'Modelo local', 'Revisión editorial'])

    def test_sentence_reserve_avoids_literal_spans_across_boundaries_and_unsupported_figures(self):
        lead = 'Seattle anunció que añadirá al veterano corredor a su equipo de prácticas.'
        first = 'Wilson agregó 87 yardas en 14 acarreos.'
        second = 'Velus Jones Jr. permanece disponible como recambio durante el resto de la campaña.'
        unsupported = 'Se espera que el refuerzo debute en 2031 con un contrato nuevo.'
        alternative = 'El grupo conservará los roles que ha utilizado en sus partidos recientes.'
        sources = ('Sus números fueron 87 yardas en 14 acarreos. Velus Jones Jr. completa el grupo.',)
        known = editorial.supported_numerals(sources[0])
        proposal = [lead, ' '.join([first, second, unsupported, alternative])]
        minimum = editorial.word_count(' '.join([lead, first, alternative]))
        selected = editorial.fit_independent_sentences(proposal, sources, known, minimum, minimum + 7)
        text = ' '.join(selected)
        self.assertTrue(text.startswith(lead))
        self.assertIn(alternative, text)
        self.assertFalse(first in text and second in text)
        self.assertEqual(editorial.copied_passages(text, sources), [])
        self.assertEqual(editorial.unsupported_numerals(text, known), [])
        self.assertIsNone(editorial.fit_independent_sentences([unsupported, *proposal], sources, known, minimum, minimum + 7))

    def test_editor_can_reject_the_whole_selected_summary_after_reading_the_original(self):
        proposals = [DRAFTS[0] + ' La versión incluye un dato secundario sin respaldo para el año 2031.']
        count = editorial.word_count(TRANSLATED[0])
        result = editorial.validate(proposals, TRANSLATED[0], TITLE_ES, count, original=ORIGINAL[0], sentence_reserve=True)
        self.assertEqual(result, [DRAFTS[0]])
        with patch.object(editorial, 'model_json', return_value={'verdict': 'reject'}) as model:
            with self.assertRaisesRegex(editorial.InvalidDraft, 'revisión editorial'):
                editorial.review_fragment(None, ARGS, result, {'texto_original': ORIGINAL[0], 'comprueba_continuidad': True})
        self.assertEqual(model.call_args.args[4]['texto_original'], ORIGINAL[0])
        self.assertIn('transiciones', model.call_args.args[3])
        schema = model.call_args.kwargs['schema']['properties']
        self.assertEqual(schema['edits']['maxItems'], 3)
        self.assertEqual(schema['edits']['items']['properties']['evidence']['maxLength'], 120)

    def test_language_queues_take_distinct_sources_and_leave_other_sites_unchanged(self):
        english = {'url': 'https://www.espn.com/nfl/story/_/id/12345678/one', 'title': TITLE}
        spanish = {'url': 'https://espndeportes.espn.com/futbol-americano/nfl/nota/_/id/12345679/uno', 'title': TITLE_ES}
        entries = [english, spanish]
        self.assertEqual(editorial.select_queue(entries, 1, 'es'), [spanish])
        self.assertEqual(editorial.select_queue(entries, 1, 'en'), [english])
        self.assertEqual(editorial.select_queue(entries, 2), [spanish, english])

    def test_completes_all_translation_before_the_draft_and_measures_spanish(self):
        calls = []
        translations = iter([{'paragraphs': [{'id': 1, 'text': TRANSLATED[0]}], 'titleEs': TITLE_ES},
                             {'paragraphs': [{'id': 1, 'text': TRANSLATED[1]}]}])

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append((stage, data.copy()))
            if stage == 'Traducción':
                return next(translations)
            if stage == 'Modelo local':
                return {'paragraphs': DRAFTS}
            return {'verdict': 'ok'}

        source_words = editorial.word_count(' '.join(ORIGINAL))
        with patch.object(editorial, 'TRANSLATION_CHARS', max(map(len, ORIGINAL)) + 1), patch.object(editorial, 'model_json', model):
            summary, translated_words, title_es = editorial.summarize(None, ARGS, TITLE, ORIGINAL, source_words, 'en')
        self.assertEqual([stage for stage, _ in calls], ['Traducción', 'Revisión de traducción'] * 2 + ['Modelo local', 'Revisión editorial'])
        self.assertEqual(calls[4][1]['texto_en_espanol'], '\n'.join(TRANSLATED))
        self.assertNotIn('texto_original', calls[4][1])
        self.assertEqual(calls[5][1]['texto_original'], '\n'.join(ORIGINAL))
        self.assertEqual(title_es, TITLE_ES)
        self.assertEqual(translated_words, editorial.word_count(' '.join(TRANSLATED)))
        count = editorial.word_count(' '.join(summary))
        self.assertGreater(count, math.floor(source_words * .55))
        self.assertTrue(math.ceil(translated_words * .45) <= count <= math.floor(translated_words * .55))

    def test_preserves_the_full_spanish_body(self):
        calls = []

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append((stage, data))
            return {'paragraphs': DRAFTS} if stage == 'Modelo local' else {'verdict': 'ok'}

        count = editorial.word_count(' '.join(TRANSLATED))
        with patch.object(editorial, 'model_json', model):
            summary, words, title = editorial.summarize(None, ARGS, TITLE_ES, TRANSLATED, count, 'es')
        self.assertEqual([stage for stage, _ in calls], ['Modelo local', 'Revisión editorial'])
        self.assertEqual(calls[0][1]['texto_en_espanol'], ' '.join(TRANSLATED))
        self.assertEqual((summary, words, title), (DRAFTS, count, TITLE_ES))

    def test_does_not_retranslate_a_spanish_body_mislabeled_as_english(self):
        nfl_title = 'El regreso triunfal de lo que nunca se había ido'
        with patch.object(editorial, 'translate_fragment') as translate:
            chunks, title = editorial.spanish_article(None, ARGS, nfl_title, TRANSLATED, 'en')
        translate.assert_not_called()
        self.assertEqual(title, nfl_title)
        self.assertEqual(chunks, [(' '.join(TRANSLATED), ' '.join(TRANSLATED))])

    def test_translates_an_english_body_and_preserves_an_already_spanish_headline(self):
        nfl_title = 'El regreso triunfal de lo que nunca se había ido'
        with patch.object(editorial, 'translate_fragment', return_value=(TRANSLATED, None)) as translate:
            chunks, title = editorial.spanish_article(None, ARGS, nfl_title, ORIGINAL, 'en')
        translate.assert_called_once_with(None, ARGS, ORIGINAL, None)
        self.assertEqual(title, nfl_title)
        self.assertEqual(chunks, [('\n'.join(ORIGINAL), '\n'.join(TRANSLATED))])
        self.assertFalse(editorial.clearly_spanish('How to watch the Carolina Panthers and the Tampa Bay Buccaneers'))

    def test_rejects_missing_text_and_changed_numeric_details(self):
        with patch.object(editorial, 'model_json', return_value={'paragraphs': [TRANSLATED[0]], 'titleEs': TITLE_ES}):
            with self.assertRaisesRegex(editorial.InvalidDraft, 'todos los párrafos'):
                editorial.translate_fragment(None, ARGS, ORIGINAL, TITLE)
        with self.assertRaisesRegex(editorial.InvalidDraft, 'modifica cifras'):
            editorial.check_translation('Vega ran 5.3 yards for the club.', 'Vega recorrió 53 yardas para el club.')
        with self.assertRaisesRegex(editorial.InvalidDraft, 'en español'):
            editorial.check_translation(ORIGINAL[0], ORIGINAL[0])

    def test_multiple_short_rows_keep_the_translation_limit_and_relative_order(self):
        rows = [f'Unknown row {i}' for i in range(37)]
        groups = editorial.article_chunks(rows, 110, preserve_paragraphs=True, max_blocks=4)
        self.assertEqual([part for group in groups for part in group], rows)
        self.assertTrue(all(len(group) <= 4 and len(' '.join(group)) <= 110 for group in groups))
        self.assertEqual(len(groups[-1]), 1)

    def test_translation_splits_after_reordered_ids_and_only_retries_the_failed_portion(self):
        original = ['No. 10', 'No. 20', 'No. 30', 'No. 40']
        calls = []
        def model(http, args, stage, system, data, max_tokens, **opts):
            if stage == 'Revisión de traducción':
                self.assertTrue(all(block['id'] > 0 for block in data['bloques']))
                return {'verdict': 'ok'}
            source = data['parrafos_originales']
            ids = [block['id'] for block in source]
            schema = opts['schema']
            self.assertEqual(schema['required'], ['paragraphs', 'titleEs'] if data.get('titular_original') else ['paragraphs'])
            paragraphs = schema['properties']['paragraphs']
            self.assertEqual([block['properties']['id']['const'] for block in paragraphs['prefixItems']], ids)
            self.assertEqual((paragraphs['minItems'], paragraphs['maxItems']), (len(ids), len(ids)))
            calls.append((ids, data.get('titular_original')))
            if ids == [3, 4]:
                raise editorial.RequestFailure(stage, 'servicio inaccesible o tiempo agotado')
            output = [{'id': block['id'], 'text': 'Número '+block['text'].split()[-1]} for block in source]
            if ids == [1, 2, 3, 4]:
                output.reverse()
            return {'paragraphs': output, 'titleEs': TITLE_ES}
        with patch.object(editorial, 'model_json', model):
            translated, headline = editorial.translate_fragment(None, ARGS, original, TITLE)
        self.assertEqual(calls, [([1, 2, 3, 4], TITLE), ([1, 2], TITLE), ([3, 4], None), ([3], None), ([4], None)])
        self.assertEqual(translated, ['Número 10', 'Número 20', 'Número 30', 'Número 40'])
        self.assertEqual(headline, TITLE_ES)

    def test_translation_uses_llama_schema_over_http_with_title_only_and_preserves_other_stages(self):
        calls = []
        def request(stage, url, **options):
            form = options['payload']['response_format']
            calls.append((stage, form))
            json_body = ('{"paragraphs":[],"titleEs":"El receptor se perdería el próximo partido"}'
                         if stage == 'Traducción' else '{"verdict":"ok"}')
            return {'choices': [{'message': {'content': json_body}}]}
        args = SimpleNamespace(corrections=1, model_url=editorial.DEFAULT_MODEL, model_name='niftl', model_timeout=40)
        translated, heading = editorial.translate_fragment(SimpleNamespace(request=request), args, [], TITLE)
        self.assertEqual((translated, heading), ([], TITLE_ES))
        self.assertEqual(calls[0], ('Traducción', {
            'type': 'json_object', 'schema': {
                'type': 'object', 'properties': {'paragraphs': {'const': []}, 'titleEs': {'type': 'string'}},
                'required': ['paragraphs', 'titleEs'], 'additionalProperties': False,
            },
        }))
        self.assertEqual(calls[1], ('Revisión de traducción', {'type': 'json_object'}))

    def test_translation_preserves_the_full_uniform_table_and_checks_unknown_values(self):
        rows = ['Arizona Cardinals', 'Helmet: Black', 'Jersey: Black', 'Pants: TBA',
                'Dallas Cowboys', 'Helmet: White', 'Jersey: Navy', 'Pants: shade number 7']
        expected = ['Arizona Cardinals', 'Casco: negro', 'Camiseta: negro', 'Pantalón: por anunciar',
                    'Dallas Cowboys', 'Casco: blanco', 'Camiseta: azul marino', 'Pantalón: tono número 7']
        with patch.object(editorial, 'translate_fragment', return_value=([expected[-1]], TITLE_ES)) as translate:
            parts, title = editorial.spanish_article(None, ARGS, TITLE, rows, 'en')
        translate.assert_called_once_with(None, ARGS, [rows[-1]], TITLE)
        self.assertEqual(parts, [('\n'.join(rows), '\n'.join(expected))])
        self.assertEqual(title, TITLE_ES)

    def test_table_statistics_accept_valid_grouping_and_written_numbers(self):
        source = 'Baker Mayfield: 1,209 passing yards, five passing touchdowns.'
        for translation in ['Baker Mayfield: 1209 yardas de pase y 5 pases de touchdown.',
                            'Baker Mayfield: 1.209 yardas de pase y cinco touchdowns por pase.',
                            'Baker Mayfield: 1,209 yardas por pase y 5 pases de touchdown.']:
            self.assertEqual(editorial.check_translation(source, translation), translation)
        self.assertTrue(editorial.same_numerals('Gained an average of 5.30 yards', 'Promedió 5,3 yardas'))
        for translation in ['Baker Mayfield: 1290 yardas de pase y 5 pases de touchdown.',
                            'Baker Mayfield: 1209 yardas de pase y 7 pases de touchdown.',
                            'Baker Mayfield: 1209 yardas en 2 juegos y 5 pases de touchdown.']:
            with self.assertRaisesRegex(editorial.InvalidDraft, 'modifica cifras'):
                editorial.check_translation(source, translation)

    def test_preserves_signed_odds_without_treating_a_score_as_negative(self):
        self.assertTrue(editorial.same_numerals('Priced at -115 before the 27-0 win', 'Cuota −115 antes del triunfo 27−0'))
        self.assertTrue(editorial.same_numerals('Went 5-4 with odds of +115', 'Marca de 5–4 y momio +115'))
        self.assertFalse(editorial.same_numerals('Priced at -115', 'Momio de +115'))
        self.assertFalse(editorial.same_numerals('Priced at +115', 'Momio de 115'))
        with self.assertRaisesRegex(editorial.InvalidDraft, 'cifras sin respaldo'):
            editorial.validate(['El precio de la selección subió a +115.'], 'La selección cotizó a −115.', TITLE_ES, 16)

    def test_matches_spanish_times_used_in_game_reports(self):
        self.assertTrue(editorial.same_numerals('1:40 p.m. on Wednesday', 'El miércoles a la 1:40 de la tarde'))
        self.assertTrue(editorial.same_numerals('11:10 p.m.', '11:10 de la noche'))
        self.assertTrue(editorial.same_numerals('12:05 a.m.', '12:05 de la noche'))
        self.assertTrue(editorial.same_numerals('4:30 a.m.', '4:30 de la madrugada'))
        self.assertFalse(editorial.same_numerals('11:10 p.m.', '11:10 de la mañana'))
        self.assertFalse(editorial.same_numerals('1:40 p.m.', '1:41 de la tarde'))

    def test_matches_clock_notation_without_permitting_a_different_time(self):
        self.assertTrue(editorial.same_numerals('The game airs at 8:15 p.m. ET on ESPN2.', 'ESPN2 transmite el juego a las 20:15 (hora del Este).'))
        self.assertTrue(editorial.same_numerals('The event runs 12:00 a.m. to 12:00 p.m.', 'El evento va de las 00:00 a las 12:00.'))
        self.assertFalse(editorial.same_numerals('Kickoff is 8:15 p.m. ET.', 'Inicio a las 20:45 horas.'))
        self.assertFalse(editorial.same_numerals('Kickoff is 8:15 a.m. ET.', 'Inicio a las 20:15 horas.'))

    def test_rejects_verbatim_text_even_across_a_bilingual_summary(self):
        with self.assertRaisesRegex(editorial.InvalidDraft, 'ocho o más'):
            editorial.validate([ORIGINAL[0]], TRANSLATED[0], TITLE_ES, 105, original=ORIGINAL[0])
        with self.assertRaisesRegex(editorial.InvalidDraft, 'ocho o más'):
            editorial.validate([TRANSLATED[0]], TRANSLATED[0], TITLE_ES, 105, original=ORIGINAL[0])

    def test_offers_the_model_exact_spans_and_rechecks_its_rewritten_draft(self):
        calls = []

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append((stage, system, data.copy()))
            if stage == 'Revisión editorial':
                return {'verdict': 'ok'}
            return {'paragraphs': [DRAFTS[0] if data.get('coincidencias_literales') else TRANSLATED[0]]}

        with patch.object(editorial, 'model_json', model):
            output = editorial.model_draft(None, ARGS, TITLE_ES, TRANSLATED[0], ORIGINAL[0], len(TRANSLATED[0].split()), 1, 1, None)
        self.assertEqual(output, [DRAFTS[0]])
        _, system, correction = calls[1]
        self.assertIn('reformula cada coincidencia literal', system)
        self.assertEqual(correction['borrador_para_reescribir'], [TRANSLATED[0]])
        self.assertIn('El entrenador explicó el miércoles que el receptor', correction['coincidencias_literales'])
        self.assertEqual(calls[2][0], 'Revisión editorial')
        self.assertEqual(calls[2][2]['texto_original'], ORIGINAL[0])

    def test_rejects_rewrite_that_keeps_a_copied_passage(self):
        with patch.object(editorial, 'model_json', return_value={'paragraphs': [TRANSLATED[0]]}) as model:
            with self.assertRaises(editorial.LiteralDraft):
                editorial.model_draft(None, ARGS, TITLE_ES, TRANSLATED[0], ORIGINAL[0], len(TRANSLATED[0].split()), 1, 1, None)
        self.assertEqual(model.call_count, 2)
        source = 'El informe cita hechos bien documentados en distintas páginas.'
        with self.assertRaises(editorial.LiteralDraft):
            editorial.validate([source.replace('documentados', 'docu\u0301mentados')], source, TITLE_ES, 20)

    def test_rewrites_only_copied_sentences_without_repeating_source_in_prompt(self):
        first, second = tuple(editorial.draft_sentences(DRAFTS[0]))
        copied = next(editorial.draft_sentences(TRANSLATED[0]))
        calls = []
        args = SimpleNamespace(corrections=1, rewrite_sentences=True)

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append(stage)
            if stage == 'Modelo local':
                return {'paragraphs': [f'{copied} {second}']}
            if stage == 'Reescritura de oraciones':
                self.assertNotIn('texto_en_espanol', data)
                self.assertNotIn('texto_original', data)
                self.assertEqual(data['oraciones'], [{'id': 1, 'text': copied, 'anterior': '', 'siguiente': second}])
                self.assertEqual(opts['schema']['properties']['paragraphs']['minItems'], 1)
                return {'paragraphs': [{'id': 1, 'text': first}]}
            self.assertEqual(data['texto_original'], ORIGINAL[0])
            return {'verdict': 'ok'}

        with patch.object(editorial, 'model_json', model):
            actual = editorial.model_draft(None, args, TITLE_ES, TRANSLATED[0], ORIGINAL[0], len(TRANSLATED[0].split()), 1, 1, None)
        self.assertEqual(actual, [DRAFTS[0]])
        self.assertEqual(calls, ['Modelo local', 'Reescritura de oraciones', 'Revisión editorial'])

    def test_rewrite_uses_ids_for_a_copied_span_across_sentence_boundary(self):
        error = editorial.LiteralDraft(['Una oración útil. Cinco palabras para la primera. Otra agrega tres.'],
                                       ['Cinco palabras para la primera. Otra agrega tres'])
        args = SimpleNamespace(corrections=1, rewrite_sentences=True)
        with patch.object(editorial, 'model_json', return_value={'paragraphs': [{'id': 3, 'text': 'Fuera de orden.'},
                                                                               {'id': 2, 'text': 'También fuera de orden.'}]}) as model:
            with self.assertRaisesRegex(editorial.InvalidDraft, 'identificador'):
                editorial.rewrite_literal_sentences(None, args, error, TITLE_ES)
        self.assertEqual([item['id'] for item in model.call_args.args[4]['oraciones']], [2, 3])

    def test_overlong_draft_can_drop_only_copied_sentences_and_still_goes_to_editor(self):
        calls = []
        padded = [DRAFTS[0] + ' ' + TRANSLATED[0], DRAFTS[1]]

        def model(http, args, stage, system, data, max_tokens, **opts):
            calls.append((stage, data.copy()))
            return {'paragraphs': padded} if stage == 'Modelo local' else {'verdict': 'ok'}

        translation, original = ' '.join(TRANSLATED), ' '.join(ORIGINAL)
        with patch.object(editorial, 'model_json', model):
            actual = editorial.model_draft(None, ARGS, TITLE_ES, translation, original, len(translation.split()), 1, 1, None)
        self.assertEqual(actual, DRAFTS)
        self.assertEqual([stage for stage, _ in calls], ['Modelo local', 'Revisión editorial'])
        self.assertEqual(calls[1][1]['texto_original'], original)
        self.assertEqual(editorial.copied_passages(' '.join(actual), (translation, original, TITLE_ES)), [])

    def test_overlong_draft_with_no_independent_lead_still_requires_rewrite(self):
        translation, original = ' '.join(TRANSLATED), ' '.join(ORIGINAL)
        with self.assertRaises(editorial.LiteralDraft):
            editorial.validate([TRANSLATED[0], *DRAFTS], translation, TITLE_ES, len(translation.split()), original=original, shorten=True)

    def test_publication_contains_the_summary_and_counts_without_full_translation(self):
        site = editorial.SiteAPI.__new__(editorial.SiteAPI)
        path = 'https://www.espn.com/nfl/story/_/id/12345678/example'
        with patch.object(site, 'request', return_value={'status': 'ready'}) as request:
            site.publish(path, DRAFTS, 80, 107, TITLE_ES, 'fingerprint')
        request.assert_called_once_with('/api/noticias/resumen', method='PUT', params={'url': path}, payload={
            'paragraphs': DRAFTS, 'titleEs': TITLE_ES, 'sourceWords': 80, 'translatedWords': 107, 'fingerprint': 'fingerprint',
        })

    def test_readback_checks_exact_content_and_spanish_counts_before_claiming_success(self):
        path = 'https://www.espn.com/nfl/story/_/id/12345678/example'
        expected = {'status': 'ready', 'language': 'es', 'paragraphs': DRAFTS, 'titleEs': TITLE_ES,
                    'sourceWords': 80, 'translatedWords': 107,
                    'summaryWords': editorial.word_count(' '.join(DRAFTS)), 'summarizedAt': '2026-12-09T05:00:00Z'}
        site = SimpleNamespace(original=Mock(return_value={'status': 'ready'}))
        editorial.confirm_summary(site, path, expected, DRAFTS, 80, 107, TITLE_ES)
        site.original.assert_called_once_with(path)
        with self.assertRaisesRegex(editorial.RequestFailure, 'difiere'):
            editorial.confirm_summary(site, path, {**expected, 'translatedWords': 80}, DRAFTS, 80, 107, TITLE_ES)
        site.original.return_value = {'status': 'processing'}
        with self.assertRaisesRegex(editorial.RequestFailure, 'Lectura de retorno'):
            editorial.confirm_summary(site, path, expected, DRAFTS, 80, 107, TITLE_ES)

    def test_fact_with_an_inferred_year_is_left_out_of_the_drafting_input(self):
        raw = {'sujeto': 'Joe Mixon', 'hecho': 'Fue liberado en marzo de 2026', 'contexto': 'Lesión anterior'}
        corrected = {'sujeto': 'Joe Mixon', 'hecho': 'Salida de Houston en marzo', 'contexto': 'Lesión anterior'}
        request = {'texto_en_espanol': 'Mixon salió de Houston el pasado mes de marzo después de una lesión.',
                   'palabras_objetivo': 10}
        with patch.object(editorial, 'model_json', return_value={'fichas': [raw, corrected]}) as model:
            self.assertEqual(editorial.extract_facts(None, ARGS, request), [corrected])
        self.assertEqual(model.call_count, 1)
        with patch.object(editorial, 'model_json', return_value={'fichas': [raw]}):
            with self.assertRaisesRegex(editorial.InvalidDraft, 'fichas contienen cifras'):
                editorial.extract_facts(None, ARGS, request)

    def test_one_reserve_of_the_same_language_is_used_only_after_a_skipped_original(self):
        one, two = ('https://www.espn.com.mx/futbol-americano/nota/_/id/12345678/one',
                    'https://www.espn.com.mx/futbol-americano/nota/_/id/12345679/two')
        items = [{'url': one, 'title': TITLE_ES, 'language': 'es'}, {'url': two, 'title': TITLE_ES, 'language': 'es'}]
        body = {'paragraphs': TRANSLATED, 'sourceWords': editorial.word_count(' '.join(TRANSLATED)), 'fingerprint': 'fragment',
                'title': TITLE_ES, 'language': 'es'}
        args = SimpleNamespace(pending_only=False, queue_file=None, limit=1, language='es', fallback_on_skipped=True,
                               model_url=editorial.DEFAULT_MODEL)
        for status in ('ready', 'unavailable'):
            site = SimpleNamespace(http=editorial.JsonHTTP(120), pending=lambda: items, original=Mock(side_effect=[{'status':status}, body]),
                                   publish=Mock())
            with patch.object(editorial,'summarize',return_value=(DRAFTS,104,TITLE_ES)) as model, redirect_stdout(StringIO()):
                self.assertEqual(editorial.process(site,args),0)
            self.assertEqual(model.call_count,1)
            self.assertEqual(site.original.call_count,2)
            self.assertEqual(site.publish.call_args.args[0],two)
        site = SimpleNamespace(http=editorial.JsonHTTP(120), pending=lambda: items, original=Mock(return_value=body), publish=Mock())
        with patch.object(editorial,'summarize',side_effect=editorial.InvalidDraft('Prueba')), redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            self.assertEqual(editorial.process(site,args),1)
        self.assertEqual(site.original.call_count,1)
        site.publish.assert_not_called()

    def test_long_article_leaves_editorial_time_for_the_next_item(self):
        clock = [1000]
        first, second = ('https://www.espn.com/nfl/story/_/id/12345678/one', 'https://www.espn.com/nfl/story/_/id/12345679/two')
        original = {'paragraphs': ORIGINAL, 'sourceWords': editorial.word_count(' '.join(ORIGINAL)),
                    'fingerprint': 'fingerprint', 'language': 'en', 'title': TITLE}

        def draft(http, args, title, *rest):
            self.assertEqual(title, TITLE)
            if clock[0] == 1000:
                clock[0] = http.deadline + 1
                raise editorial.StopWork()
            self.assertGreater(http.remaining(), 200)
            return DRAFTS, 97, TITLE_ES

        args = SimpleNamespace(pending_only=False, queue_file=None, limit=2, model_url=editorial.DEFAULT_MODEL)
        with patch.object(editorial.time, 'monotonic', side_effect=lambda: clock[0]), patch.object(editorial, 'summarize', draft):
            site = SimpleNamespace(http=editorial.JsonHTTP(800), pending=lambda: [{'url': first, 'title': 'Uno'}, {'url': second, 'title': 'Dos'}],
                                   original=lambda url: original, publish=lambda url, *payload: self.assertEqual(url, second))
            with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
                self.assertEqual(editorial.process(site, args), 0)


if __name__ == '__main__':
    unittest.main()
