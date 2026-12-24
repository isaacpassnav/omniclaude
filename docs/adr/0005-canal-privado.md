# ADR 0005 — Canal privado para archivos y capturas

Estado: **aplazado** (2026-12-24). Nada de esto está implementado. El bot sigue como está: solo texto.

## Problema
La meta es usar la laptop desde el celular como si se estuviera delante. Eso incluye recibir archivos y capturas, y
los chats con bots de Telegram no van cifrados de extremo a extremo: Telegram podría leer el contenido. El
redactor de secretos solo revisa texto. El código TOTP demuestra quién pide, pero no cifra nada.

## Opciones
| | A. Cifrado en el código | B. Red privada (Tailscale) |
|---|---|---|
| Instalar | Nada: se descifra en el navegador del celular | App en laptop y celular, más una cuenta |
| Telegram ve el contenido | No, solo datos cifrados | No, solo un enlace |
| Archivos y capturas | Sí (el bot envía hasta 50 MB y recibe hasta 20 MB) | Sí |
| Pantalla en vivo | No | Posible |
| Punto débil | La página web (cuenta de GitHub) y la clave guardada en el navegador | La cuenta de Tailscale |

- **A:** un QR en la laptop comparte la clave una sola vez, sin pasar por Telegram. AES-256-GCM con lo que ya traen
  Node y el navegador. Una página estática cifra y descifra en el celular.
- **B:** el bot manda un enlace de un solo uso que solo abre en los dispositivos del dueño.
- **Descartadas:** otra app de mensajería (Signal no tiene bots oficiales; Matrix exige rehacer el bot) y túneles
  públicos que terminan el cifrado en un tercero.

## Preferencia actual
El dueño prefiere no instalar nada (A), pero A no cubre la pantalla en vivo. Por eso se decide más adelante.

## Al retomarlo
1. Decidir si la pantalla en vivo es necesaria: si lo es, A no alcanza.
2. Definir el celular: iPhone y Android guardan la clave y abren archivos de forma distinta.
3. Probar antes de diseñar: con A, cifrar una captura y abrirla en el celular; con B, conectar en una red con inspección TLS.
4. Hasta entonces, **no enviar archivos ni capturas por Telegram**.
