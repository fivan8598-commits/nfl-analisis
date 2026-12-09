# Actualización de Niftl

GitHub Actions consulta la cartelera, la disponibilidad, los reportes de club y las actas de Niftl. Esas lecturas activan las revisiones de las fuentes en el servidor cuando corresponden. El registro muestra la hora del último corte y cuántos partidos finalizados tienen acta e individuales. Si el servidor sigue revisando, el script vuelve a consultar.

## Cadencia y uso

- Cada cinco minutos durante las ventanas habituales de partidos del domingo, incluida la noche.
- Cada diez minutos durante las ventanas nocturnas de lunes y jueves. Las ventanas especiales de la temporada 2026–27 se revisan cada diez o quince minutos. Revisa esas excepciones al publicarse el siguiente calendario.
- Cada media hora de forma general, todo el año.

GitHub programa las ejecuciones en UTC y puede retrasarlas o descartarlas durante periodos de carga. Usa las marcas de consulta obtenidas en cada informe para medir la frecuencia efectiva.

Las tareas de actualización y noticias consultan el sitio con una credencial temporal de GitHub Actions para la audiencia `niftl-feed-refresh`. Cada tarea requiere acceso de lectura al repositorio y emisión de identidad OIDC. Cada revisión incorpora las actas y los partes que la fuente ya publicó. Los resultados confirmados se conservan si ESPN o la NFL presentan demora.

El flujo **Actualizar noticias de Niftl** ejecuta el productor de líneas en un job independiente, cada cinco minutos y también con **Run workflow**. El productor confirma la cartelera ESPN de las próximas 48 horas y consulta las tablas públicas de ESPN, OddsLive y PBA. Conserva la fuente, la hora y el formato de cada oferta comprobada. Entrega tableros al sitio en lotes de hasta cuatro y 500 KB con la identidad temporal ya configurada. Cuando faltan ofertas verificables se conserva el último corte disponible. Los rechazos se registran con el estado HTTP, el número de tableros y el tamaño del lote.

El respaldo en `snapshots/lineas` contiene capturas comprobadas con sus cortes originales. El productor escoge por proveedor la observación vigente más reciente y prefiere la consulta directa si coincide la hora. El respaldo caduca con las mismas reglas que una consulta nueva.

## Operación de los dos sitios NFL

El flujo general consulta ambos sitios. Noticias y resúmenes se revisan por separado en cada sitio. El productor de momios consulta a los proveedores una vez por ejecución y entrega cada tablero vigente a los destinos seleccionados. El estado HTTP y los conteos de cada entrega aparecen en el registro.

El job «Revisar y comprobar picks de Niftl solo NFL» usa OIDC de `noticias.yml` en `main` con audiencia `niftl-feed-refresh`. Envía un POST sin cuerpo a `/api/interno/revisar-picks` y confirma la misma revisión con GET a `/api/interno/estado-picks`. El resumen de Actions distingue aciertos, fallos, nulos y pendientes, muestra los cortes de cartelera y actas y advierte cuando la cartelera conserva un corte anterior. El job requiere JSON válido y un informe de hasta cinco minutos de antigüedad.

Cada origen conserva sus propios cortes y resultados. La base de temporada y el histórico del Excel tienen un proceso de publicación separado. Estos jobs refrescan las fuentes deportivas y los picks sobre la base que tenga cada sitio.

## Pulso de Niftl solo NFL

`niftl-minuto.yml` hace una lectura de estado por ejecución y envía un POST si el sitio solicita revisión o conserva un corte parcial. La autenticación usa OIDC de este workflow en `main` con audiencia `niftl-feed-refresh` para `/api/interno/minuto`. GitHub Actions acepta un cron de cinco minutos y puede demorar o saltar disparos. El log mide las respuestas efectivas del sitio.

El runner alojado hace una sola pasada. Para sostener un sondeo por minuto mientras haya partido activo o inicio previsto en los próximos diez minutos, el operador puede registrar un runner propio con Node.js 22 o superior y las etiquetas `self-hosted`, `linux` y `niftl-minute`, y fijar la variable del repositorio `NIFTL_MINUTO_RUNNER=enabled`. Con ese runner, el sondeo termina al cerrar la ventana o a los 105 minutos. Una ejecución simultánea se queda en cola y puede tomar el relevo. El pulso atiende todos los cruces en una sola revisión y mantiene el trabajo de noticias y Tribuna en sus flujos existentes.

El despacho manual de `niftl-minuto.yml` ejecuta una pasada por defecto. La opción `ventana` usa el runner propio cuando está habilitado.

## Ejecución

Coloca estos archivos en `main`, la rama predeterminada, después de publicar la versión de Niftl solo NFL que autoriza las dos rutas del informe. En **Actions**, abre **Actualizar Niftl** y selecciona el destino **solo-nfl** en **Run workflow**. Luego ejecuta **Actualizar noticias de Niftl** con el mismo destino y consulta el resumen del job de picks. También puedes usar `gh` con permiso para despachar Actions.

```sh
gh workflow run niftl-refresh.yml --ref main -f destino=solo-nfl
gh workflow run noticias.yml --ref main -f destino=solo-nfl
```

La opción manual predeterminada es **tribuna**. Los resúmenes admiten **solo-nfl** para consultar su cola o publicar ediciones manuales en ese sitio. El campo `editorial` acepta un objeto o una lista de hasta tres ediciones con URLs distintas. Cada una se coteja con la huella del original y se verifica tras guardarse.

```sh
node --test
```

Para comprobar la rueda de fuentes públicas desde otra red, ejecuta `node refresh-lines.mjs --dry-run`. Muestra el número de partidos, tableros y ofertas por fuente sin publicar ni pedir una credencial de GitHub Actions.

## Evaluación histórica de yardas

En el corte del 9 de diciembre de 2026 se compararon dos proyecciones sencillas en 8,324 casos de temporada regular. Ambas usaron las mismas cinco actuaciones anteriores del jugador. La tabla muestra el error absoluto medio en yardas. Un valor menor indica una proyección más cercana al resultado.

| Mercado | Casos | Mediana de cinco | Media de cinco |
| --- | ---: | ---: | ---: |
| Pase | 1,092 | 67.63 | 66.34 |
| Acarreo | 2,024 | 26.34 | 25.99 |
| Recepción | 5,208 | 24.94 | 24.68 |

El periodo evaluado abarca del 12 de octubre de 2023 al 7 de diciembre de 2026. Estos errores miden yardas. El rendimiento de los picks con momio se evalúa por separado a partir de las selecciones archivadas antes del partido. El desglose por temporada incluye los casos en que la mediana tuvo menor error. [Resultados y huellas de los datos](snapshots/evaluacion-base-historica-2026-12-09.json)

Para repetir la evaluación, pasa el directorio `public/data` de la versión de NIFTL que quieras medir.

```sh
node scripts/evaluar-base-historica.mjs /ruta/a/niftl/public/data
```
