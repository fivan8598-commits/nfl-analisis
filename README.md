# Actualización de Niftl

GitHub Actions consulta la cartelera, la disponibilidad, los reportes de club y las actas de Niftl. Esas lecturas activan las revisiones de las fuentes en el servidor cuando corresponden. El registro muestra la hora del último corte y cuántos partidos finalizados tienen acta e individuales. Si el servidor sigue revisando, el script vuelve a consultar.

## Cadencia y uso

- Cada cinco minutos durante las ventanas habituales de partidos del domingo, incluida la noche.
- Cada diez minutos durante las ventanas nocturnas de lunes y jueves. Las ventanas especiales de la temporada 2026–27 se revisan cada diez o quince minutos. Revisa esas excepciones al publicarse el siguiente calendario.
- Cada hora de 06:13 a 23:13 de Cancún, de agosto a febrero, para revisar fuentes fuera de los partidos.

El mes con más disparos durante la temporada de referencia es enero de 2027, con 1,632 jobs programados, incluidos los solapes horarios. Los jobs suelen consumir un minuto de Linux cada uno. Los reintentos manuales, las ejecuciones largas y otros repositorios comparten el presupuesto de Actions. GitHub ejecuta el cron según la disponibilidad de sus runners y puede retrasar un job.

Las tareas de actualización y noticias consultan el sitio con una credencial temporal de GitHub Actions para la audiencia `niftl-feed-refresh`. Cada tarea requiere acceso de lectura al repositorio y emisión de identidad OIDC. Cada revisión incorpora las actas y los partes que la fuente ya publicó. Los resultados confirmados se conservan si ESPN o la NFL presentan demora.

El flujo **Actualizar noticias de Niftl** ejecuta el productor de líneas en un job independiente, cada cinco minutos y también con **Run workflow**. El productor confirma la cartelera ESPN de las próximas 48 horas y consulta las tablas públicas de ESPN, OddsLive y PBA. Conserva la fuente, la hora y el formato de cada oferta comprobada. Entrega tableros al sitio en lotes de hasta cuatro y 500 KB con la identidad temporal ya configurada. Cuando faltan ofertas verificables se conserva el último corte disponible. Los rechazos se registran con el estado HTTP, el número de tableros y el tamaño del lote.

El respaldo en `snapshots/lineas` contiene capturas comprobadas con sus cortes originales. El productor escoge por proveedor la observación vigente más reciente y prefiere la consulta directa si coincide la hora. El respaldo caduca con las mismas reglas que una consulta nueva.

## Ejecución

Coloca estos archivos en la rama predeterminada del repositorio. En **Actions**, selecciona **Actualizar Niftl** y **Run workflow** para verificar el primer registro. Las ejecuciones programadas usan la misma rama.

```sh
node --test
```

Para comprobar la rueda de fuentes públicas desde otra red, ejecuta `node refresh-lines.mjs --dry-run`. Muestra el número de partidos, tableros y ofertas por fuente sin publicar ni pedir una credencial de GitHub Actions.
