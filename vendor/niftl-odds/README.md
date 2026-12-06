# Lectores públicos de momios de NIFTL

Copia autocontenida de los lectores y validadores públicos de Sites (c5a9d3028686486066a5338ce3dd0b7982a983ef). Node ejecuta estos archivos sin paquetes externos.

- `lineas-jornada.mjs`, `lineas-espn.mjs` y `lineas-pba.mjs` conservan `consultarLineas` y sus fuentes públicas. Cambian las rutas de importación.
- `market-source.mjs` conserva las URL exactas y la ventana de frescura. La lista de nombres procede de `src/app/clubes-media.json`.
- `market-lines.mjs` conserva `publishedLineBoard` y `propBoardOffers`.
- `primitives.mjs` reúne `localDay`, `kickoffMs`, `confirmedFuture`, `parseAmerican`, `parsePropLine` y `boundedText` sin las funciones ajenas a este productor.

Al actualizar los lectores de Sites, sincroniza esta copia y vuelve a ejecutar las pruebas del productor y `node refresh-lines.mjs --dry-run`. Conserva el corte y la fuente de cada oferta.
