# motorizadoapp · Shanghai Express / Chifa Shanghai

Aplicación web **con servidor real** (no es APK) para que el motorizado active el **GPS real** desde el navegador de su celular y se vea moverse en tiempo real en el mapa de Abancay. Incluye panel de motorizado, mapa de seguimiento para el cliente/local y panel de supervisor con toda la flota y los pedidos.

Sin dependencias: solo **Node.js 18 o superior**.

## Páginas

| Ruta | Para quién | Acceso |
|---|---|---|
| / | Panel del motorizado: pedidos entrantes, datos del reparto, activar GPS, estado, mapa | PIN de motorizado (RIDER_PIN) |
| /mapa?id=SH-01 | Mapa de seguimiento en vivo de un pedido | Sin PIN (solo muestra ese código) |
| /supervisor | Supervisor: toda la flota, pedidos, crear/limpiar pedidos de prueba | PIN de supervisor (SUPERVISOR_PIN) |

## Arrancar

    cd motorizadoapp
    node server.js

Abre http://localhost:3456. Variables (RIDER_PIN y SUPERVISOR_PIN son obligatorias; el servidor no inicia sin ellas):

| Variable | Por defecto | Uso |
|---|---|---|
| PORT | 3456 | Puerto |
| HOST | 0.0.0.0 | Interfaz |
| RIDER_PIN | (obligatoria) | PIN del motorizado |
| SUPERVISOR_PIN | (obligatoria) | PIN del supervisor |
| DATA_FILE / ORDERS_FILE | data/sessions.json, data/orders.json | Dónde se guardan posiciones y pedidos |

En segundo plano:

    nohup node server.js >/tmp/motorizadoapp.log 2>&1 </dev/null &

Como servicio (systemd) en un VPS o Raspberry Pi:

    [Unit]
    Description=motorizadoapp Shanghai Express
    After=network.target

    [Service]
    WorkingDirectory=/opt/motorizadoapp
    ExecStart=/usr/bin/node server.js
    Environment=PORT=3456
    Restart=always
    User=pi

    [Install]
    WantedBy=multi-user.target

## HTTPS obligatorio para el GPS

Los navegadores solo permiten el GPS en páginas **HTTPS** (o localhost). Opciones:

- **Túnel rápido de Cloudflare** (gratis, HTTPS, sin pantalla de advertencia):

      cloudflared tunnel --url http://127.0.0.1:3456

  Si la red bloquea QUIC, usa --protocol http2. La URL https://xxxx.trycloudflare.com cambia cada vez que se reinicia el túnel.
- **Servidor propio / VPS** con dominio y HTTPS (Caddy o Nginx + Let's Encrypt). Si usas Nginx como proxy, desactiva el buffering para SSE:

      location /api/ { proxy_pass http://127.0.0.1:3456; proxy_buffering off; proxy_read_timeout 1h; }

## Cómo vincularlo

1. El motorizado abre /, escribe su nombre, el código del pedido (por ejemplo SH-01 o el código que aparece en "Pedidos entrantes"), el detalle/destino y el PIN de motorizado.
2. Toca **Activar GPS en vivo** y permite la ubicación. La pantalla se mantiene encendida si el navegador soporta Wake Lock.
3. Toca **Copiar enlace del mapa en vivo** y comparte https://<host>/mapa?id=<codigo> con el cliente o el local.
4. Cambia el estado: Recogiendo, En camino, Llegando, Entregado.
5. El supervisor entra en /supervisor con el PIN de supervisor y ve a todos los motorizados y pedidos a la vez.
6. **Pedidos entrantes**: los pedidos creados desde Shanghai Express o los de prueba del supervisor aparecen en /. Con **Tomar pedido** se cargan el código y el detalle automáticamente.
7. **Shanghai Express** (/express/ del sitio): al confirmar un pedido lo envía a POST <servidor>/api/orders y su mapa de seguimiento escucha /api/rider/stream?id=<codigo real>. Si el servidor no responde, Express sigue con su simulación.

## API

Todas las respuestas llevan CORS abierto (Access-Control-Allow-Origin: *).

| Método y ruta | Descripción |
|---|---|
| GET /health | { ok: true, riders, sessions } |
| POST /api/rider/location | { id, name, lat, lng, accuracy, speed, heading, status, orderDetail, destination, pin }. PIN de motorizado. Guarda posición y rastro (últimos 80 puntos) y avisa por SSE. speed en m/s (como lo entrega el navegador). |
| POST /api/rider/status | { id, status, pin, name?, orderDetail? }. Estados: disponible, recogiendo, en_camino, llegando, entregado. |
| GET /api/rider/live?id=<id> | Último estado y rastro de ese código. |
| GET /api/rider/stream?id=<id> | SSE de ese código (snapshot, update, deleted), heartbeat cada 15 s. |
| DELETE /api/rider/session?id=<id>&pin=<RIDER_PIN> | Borra la sesión de ese código. |
| GET /api/supervisor/fleet?pin=<SUPERVISOR_PIN> | Todos los motorizados y pedidos. |
| GET /api/supervisor/stream?pin=<SUPERVISOR_PIN> | SSE de toda la flota (evento fleet). |
| POST /api/orders | Crea pedido { items, total, customerName, address, notes, phone, payment, isTest, pin }. Código SH-101, SH-102... Los de prueba (isTest: true) requieren PIN y reciben código PRUEBA-01, PRUEBA-02... Estado inicial pendiente. |
| GET /api/orders | Lista de pedidos. GET /api/orders?id=<id> devuelve uno. |
| GET /api/orders/stream | SSE de la cola de pedidos (evento orders). |
| POST /api/orders/assign | { orderId, riderName, status?, pin }. PIN de motorizado o de supervisor. |
| DELETE /api/orders/tests?pin=<SUPERVISOR_PIN> | Borra solo los pedidos marcados como prueba (isTest: true o código PRUEBA-). Nunca borra pedidos reales ni rangos. |

## Prueba sin salir a la calle

En / hay un botón discreto **Probar movimiento (simulación)**, marcado como PRUEBA. Mueve la moto por una ruta de ejemplo en Abancay para ver el seguimiento bajo techo.

## Archivos

    motorizadoapp/
      server.js
      README.md
      data/                 (se crea solo: sessions.json, orders.json)
      public/
        index.html          panel del motorizado
        mapa.html           seguimiento en vivo
        supervisor.html     panel de supervisor
        assets/             Leaflet, estilos, scripts, logo y fuentes
