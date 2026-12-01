# Protocolo agar.io atual vs. core de 2016

Capturado em 2026-11-30 no cliente oficial (agar.io, `agario.core.wasm`), modo espectador,
sem spawn. Comparado com o `console.log` do Late2016agar (core asm.js, protocolo 9).

## 1. Encontrar servidor

- `POST https://webbouncer-live-v8-0.agario.miniclippt.com/v4/findServer`
- Headers: `Content-Type: application/octet-stream`, `x-client-version: 31129`,
  `x-support-proto-version: 15.0.3`
- Corpo (protobuf à mão, comprimentos de 1 byte):
  `0A <len> 0A <len(region)> <region> 12 <len(mode)> <mode>`
  - ex. FFA: `0a110a0945552d4c6f6e646f6e12043a666661` = region `EU-London`, mode `:ffa`
  - outros modos: `:battleroyale`, `:teams`, `:experimental`
- Resposta JSON: `{"endpoints":{"http":H,"https":H},"status":"ok"}`
  - H = `web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/35-176-112-75`
- Outros endpoints vistos no arranque: `/getLatestID`, `/info`, `/getCountry`, `/v4/createToken`.

## 2. WebSocket

- URL: `wss://` + `endpoints.https` (sem subprotocolo), `binaryType = "arraybuffer"`.

## 3. Handshake (texto simples)

| Direção | Bytes | Notas |
|---|---|---|
| C→S | `FE 17 00 00 00` | protocolo 23 |
| C→S | `FF 99 79 00 00 00 00 00 00` | **9 bytes**: u32 31129 + u32 0 (o agarbot manda 5 bytes / 31125) |
| S→C | `F1 <u32 K> <string versão>\0` | ex. K=`0x4d6cc1ca`, versão `25.5.4-8-g47678c85` |

## 4. Encriptação (confirmada contra tráfego real)

- XOR byte a byte: `byte[i] ^= (key >>> ((i % 4) * 8)) & 0xFF`.
- **Entrada** (S→C, depois do F1): `key = K ^ 31129`. Roda com `rot()` ao receber opcode 18 (não observado, vem do agarbot).
- **Saída** (C→S, depois do F1): `key = murmur2(endpoints.https + versãoString, 255)`, ou seja,
  host **e caminho**, sem `wss://`. Depois de **cada** envio: `key = rot(key)`.

```js
const M = 0x5bd1e995;
function murmur2(s, seed) { /* MurmurHash2 32-bit sobre char codes & 0xFF */ }
function rot(e) {
  e = Math.imul(e, M);
  e = Math.imul(e >>> 24 ^ e, M) ^ 114296087;   // 0x06D00517
  e = Math.imul(e >>> 13 ^ e, M);
  return (e >>> 15 ^ e) >>> 0;
}
```

## 5. Servidor → cliente (desencriptado)

| Op | Formato | Core 2016 |
|---|---|---|
| 0xFF 255 | `FF <u32 tamanho> <bloco LZ4>`; o 1.º byte descomprimido é o opcode interno (16, 64) | tem handler 255, formato a verificar; **descomprimir no shim** |
| 16 | `u16 eatCount, eatCount×(u32,u32)`; células: `u32 id (0=fim), i32 x, i32 y, u16 size, u8 flags`, `[u8 ext se flags&0x80]`, `[rgb se &0x02]`, `[skin\0 se &0x04]`, `[nome UTF-8\0 se &0x08]`, `[+4 bytes se ext&0x04]`; depois `u16 removeCount × u32` | 2016 não conhece `ext`/0x80; **reescrever** |
| 64 | `40` + 4×f64 (minX,minY,maxX,maxY) + 8 bytes extra | cortar para 33 bytes |
| 53 (54 em party) | `35`, entradas: `u8 flags` + `[nome\0 se &0x02]` + `[u32 id se &0x04]` (0x08 = eu, 0x10 = amigo); muitas entradas só com id | converter para **49**: `u32 count, (u32 id, nome\0)` |
| 226 | `E2 <u16>` ping | responder `E3 <mesmo u16>` no shim |
| 242 | `F2 <u32>` | descartar |
| 69 | minimapa/ghost cells | descartar |
| 161 | `A1` (1 byte) | descartar |
| 178 | `B2 <u32>` (só battle royale) | descartar |
| 17, 18, 20, 32, 240, 85/87 | **não observados** (sem spawn) | a confirmar no primeiro teste a jogar |

## 6. Cliente → servidor (antes de encriptar)

| Op | Atual | Core 2016 (visto no log) |
|---|---|---|
| 254 | `FE 17000000` | `FE 09000000`: reescrever |
| 255 | `FF 99790000 00000000` | `FF 00000000`: reescrever |
| 16 rato | `10 <i32 x> <i32 y> <u32 K>` (13 bytes) | `10 <x> <y> 00000000`: pôr K no fim |
| 0 spawn | `00 <nick UTF-8>\0` | `00 <nick>\0`: converter para UTF-8 |
| 227 pong | `E3 <u16>` (3 bytes) | 2016 manda `E3 0000`: o shim trata do ping |
| 1, 17, 18/19, 21 | espectar, split, Q, eject (do agarbot, não observados) | igual |
| 88 captcha | `58 <token>\0` em resposta a 87 (reCAPTCHA v3, do agarbot) | não existe; o shim trata |

## 7. Confirmado com spawn como convidado (Teams)

- O spawn é `00 <nick>\0`, igual ao de 2016. O servidor responde `32 <u32 id>`.
- Teams: o `50` (u32 count + f32 por equipa) é passado ao core tal como chega.
- A jogar, o `64` também chega com retângulos pequenos (a vista, não a borda). O shim só passa o primeiro
  quadrado grande (~14142 de lado) e os que têm o mesmo tamanho.
- Não houve `17` (câmara), `240` nem captcha. O cliente atual já não pede reCAPTCHA por defeito:
  só o pede se a sessão for rejeitada, e nesse caso manda o token como `?recaptcha_token=` no URL do WebSocket.
- O pacote 16 de 2016 (`jc()` em `agario.core.pretty.js.js:4560`) tem o mesmo formato que o atual
  e já salta o byte `ext`. A única diferença: não salta os 4 bytes de `ext & 0x04`.

## 8. Conta (opcode 102, protobuf) — confirmado com login Google

- Os dois sentidos levam `66 <Envelope>`. `Envelope{1 contentType (1 = sem compressão), 2 Req, 3 bytes zlib, 4 tamanho}`.
- `Req{1 type, <type> payload}`. Tipos usados: 10 login, 11 resposta, 20 disconnect, 30 ping → responder 31 pong
  com o mesmo `pingId`, 62 game over.
- `Login_request{1 realm (2 Facebook, 4 Google), 2 Device{1 platform=5, 2 "3.11.29", 3 0, 4 0}, 3 Tokens{1 auth}}`.
  `auth` é o `accessToken` do Facebook ou o `id_token` do Google (`gapi.auth2`).
- `Login_response` campo 7 `User_info{1 userId, 2 displayName, 3 xp, 4 level, 8 Realm_info{3 avatarUrl}}`.
- `Disconnect{1 reason}`: reason 3 = a mesma conta fez login noutro socket.
- O esquema de 2016 (UI da Miniclip de 2016) é incompatível (Login_request.authToken passou a mensagem
  Tokens, Login_response reorganizado, carteira, etc.): o shim trata a conta e não passa o 102 ao core.
- O core de 2016 chama `window.logout()` ao receber o opcode 104 (é descartado).

## 9. Party

- Criar: `POST v4/createToken` com `{1 {1 "EU-London:party", 2 ""}}` → `{"token":"ABC123"}`.
- Servidor: `POST v4/getToken` com `{1 {1 região, 2 ":party"}, 3 {1 token}}` → `{"endpoints":…, "status":"ok"}`
  (404 se o código não existir).
- WebSocket: `wss://<endpoint>?party_id=<token>`.

## 10. Skins

- `GET <master>/getLatestID` → id da config (ex. 10935).
- `https://configs-web.agario.miniclippt.com/live/v15/<id>/GameConfiguration.json` → `gameConfig`:
  - `Gameplay - Equippable Skins`: `productId` `skin_x` → registado como `%x`, imagem `<base>/<image>`
    (`base` do `checksums/_manifestBase.json`). `uses_spine` = animada, sem imagem estática.
  - `Gameplay - Free Skins`: por nome (ex. `poland`).
  - `Gameplay - XP to Level`: `xpToNextLevel` por nível.
- Skins personalizadas `%custom_…`: `https://configs.agario.miniclippt.com/live/custom_skins/skin_custom_….png`
  (cor no `.meta`).
- Core de 2016: `core.registerSkin(nome, nomeRegisto, url, flags, cor)`, a mesma assinatura de hoje.

## 11. Outras diferenças encontradas a jogar

- O servidor nunca manda o nome da tua própria célula; o shim acrescenta-o.
- `ext & 0x04`: os 4 bytes são o player id do dono da célula. Em FFA só se viu na tua célula, mas
  numa party vem nas células de todos os jogadores: o nosso player id só se tira das nossas células
  (antes, o de outro jogador passava por nosso e o leaderboard mostrava-o com o nosso nome). Nas
  outras células, o nome + player id servem para dar nome às entradas do leaderboard que só têm id.
- `50` (pie de Teams): 7 bytes por equipa (f32 + 3), o core de 2016 lê só o f32.
- `103`, `161`, `242`, `69`: descartados.

- `49` (leaderboard de 2016): `u32 count, (u32 flags, nome\0)`. O primeiro u32 de cada entrada não é
  um id: o core pinta a entrada (vermelho; rosa no tema do shim) quando `flags & 1`. O shim escreve 1
  nas entradas nossas (flag 0x08 do `53`, o nosso player id ou, em multibox, o player id da outra
  ligação) e 0 nas outras.
- `54` (servidores de party): a mesma lista do `53`, mas depois de 2 bytes a mais (`01 00`, `00 00`,
  `02 00` vistos: u16, significado por confirmar). Flags vistas: 0x08 = eu (sem nome nem id),
  0x10 = amigo (o outro jogador do multibox, com nome e id). Lido a
  partir do byte 1, dava duas entradas vazias no topo e empurrava todos (e a nossa, a vermelho) dois
  lugares para baixo.
- Nomes: o core de 2016 trata UTF-8 de 4 bytes (emoji) tanto no envio (`00 nick\0`) como no desenho.
  As bandeiras (🇵🇹) aparecem como letras no Windows, igual ao agar.io atual.
- Células "nossas" no core: o `32` junta o id a uma lista (vetor +576) que só o `20` ou o `18`
  limpam; uma célula é nossa (vetor +588) quando aparece num `16` com um id dessa lista. A câmara é a
  média simples dessas células. Em multibox, um id nosso comido ou removido que volta num `16`
  atrasado da outra ligação voltava a ser nosso (célula fantasma que puxa a câmara): o shim marca
  esses ids como mortos e não os volta a mandar ao core. As células "nossas" do core são calculadas
  a partir de tudo o que lhe é enviado (células presentes e lista de ids), não só do que tem desde o
  `32`: um id removido que volta é apanhado outra vez. Uma peça nossa parada há 1 s enquanto outra da
  mesma ligação se mexe sai do core (sem ficar marcada como morta) até se voltar a mexer.
- Memória do core: o mundo está no endereço 8; cada célula da lista +588 tem o id em +12 e a posição
  e o tamanho desenhados neste frame em f32 +20/+24/+28 (interpolados em 100 ms de +32/+36/+40 para
  +44/+48/+52). A lista +588 é a que a câmara segue: o shim lê-a para apanhar fantasmas.
- Desenho de uma célula no core: `save`, polígono exterior preenchido com a cor mais escura (a
  borda), polígono interior com a cor da célula (e a skin recortada nele), nome, `restore`. A borda
  rosa do multibox é o polígono exterior das células jogadas preenchido a rosa (e com contorno rosa),
  reconhecido pelo centro e tamanho que o core está a desenhar (memória, acima).

- Servidores públicos (FFA, Teams, Experimental): cada ligação tem o mapa deslocado, espelhado (X
  e/ou Y invertidos, vistas as quatro combinações) e esticado por eixo (até ~0,9%; a borda não mede
  14142). Medido com duas ligações ao mesmo servidor em spectate (mesma vista): ~300 comidas
  alinhadas pela orientação certa contra ~10 pelas outras. Nas parties só há deslocamento (a borda
  mede 14142 nas duas). O shim: escala = tamanho da borda de referência / tamanho da borda da ligação
  (por eixo, trocados num quarto de volta); orientação e deslocamento pela comida em comum.

## 12. Por confirmar

- Se o servidor público fecha às vezes a segunda ligação quando ela faz spawn (visto uma vez em FFA
  com multibox; noutra vez jogou normalmente).

- Se 18 roda mesmo a chave de entrada.
- Se os flags do core `a[82]` e `c[676]` abrem sozinhos no domínio agar.io (há fallback com `?late_gates=1`).
- O formato atual de `71` (compra com moedas), `111`, `113` e `62` (só testados com respostas simuladas
  a partir do formato do `75` e do que o shim já lia).

## 13. Loja de 2016 (UI da Miniclip, `mc/agario.js`)

- A UI recebe envelopes por `MC.onMobileData(bytes)` (o core chamava-o com o `102` do servidor) e envia
  por `core.proxyMobileData(bytes)`. O shim liga-se aos dois: o core já não vê o `102`.
- Login e pings ficam com o shim (o `Login_request` de hoje é diferente). Quando chega o `11`, o shim
  entrega à UI um `Login_response` no esquema de 2016 e repete até `MC.isUserLoggedIn()`.
- Esquema de 2016 (extraído de `writeToBuffer` em `mc/agario.js`), diferenças para hoje:
  - `User_wallet_item`: 2016 `{1 productId, 2 quantity}`; hoje `{1 type, 2 productId, 3 amount}`.
  - `productUpdates` (em `Wallet_updates`, respostas de boost/evento/compra, `Game_over`): em 2016 é
    uma lista de `User_data_update{1 type, 10 Xp_level_update, 20 Product_update}`, com
    `Product_update{1 origin, 2 productId, 3 finalAmount, 4 deltaAmount (int32), 5 type}`.
    Hoje `Wallet_updates{2 Product_update{1 origin, 2 User_wallet_item}}`.
  - `User_info` 8: 2016 `uint32 questsCompleted`, hoje uma mensagem (não é passado).
  - `Login_response` 1 realm: Google é 3 em 2016 e 4 hoje. Campos 6, 13, 14, 15 vão vazios.
  - `Wallet_updates` chega como tipo 75 hoje e é o 77 em 2016.
  - Iguais, passam tal como chegam: `User_setting`, `User_boost_item`, `User_timed_event`, `81`, `116`,
    `20`, e os pedidos `80` (equipar skin), `110` (moedas grátis), `112` (boost), `70` (compra).
    Os bytes de `80`, `110` e `112` que a UI de 2016 manda são iguais aos que o shim já usava.
- Config: a UI lê `config_url/<id>/GameConfiguration.json` e `<lang>_text.json` (v15 hoje, mesmo
  layout). O shim dá-lhe cópias adaptadas por `blob:` (XHR interceptado):
  - falta `Default Settings - Localization` (`defaultLanguage`);
  - skins: `tab` (de `Visual - Tabs Associations` pelo `skinType`, agrupado em PREMIUM, VETERAN,
    FREE e EVENTS, porque os ~100 tabs sazonais de hoje não cabem na barra de 2016), `type`/`originId`
    (de `referenceSheet`/`referenceValue`: Soft Purchases = SOFT, XP to Level = REWARD);
    as que não se compram (sem preço em moedas, ou animadas) ficam num tab escondido (só em Owned);
    as `promotional` com preço passam a `default` (só apareciam com uma promoção ativa);
  - boosts: `type` SOFT quando há preço em moedas; `Shop - Coins` vazio (dinheiro real desligado);
  - `PromotionSystemConfiguration.plist`: lista vazia (as promoções de hoje são ofertas a dinheiro);
  - textos: `en_text.json` passou a lista `{k, v}`; `en_client_text.json` mantém o mapa de 2016.
- Moedas grátis (`110` → `111`): a janela de 2016 só começava a ouvir a resposta no `initialize`
  (depois da animação), e uma resposta rápida perdia-se ("Processing transaction..." para sempre).
  O `mc/agario.js` guarda a hora e o timer de cada resposta e a janela usa-a se já chegou. Também
  já não fica à espera quando o cliente acha que o bónus não está pronto (sai sem pedir nada). O
  shim põe sempre o `User_timed_event` `hourlyBonus` no `111` (a UI troca todos os timers por esse) e,
  se o servidor não responder em 6 s, dá à UI um `111` com o timer que conhece (pelo menos 1 minuto).
- Skins no core: com a config carregada, a UI regista todas as skins no core com a imagem "alta"
  (`Banana_hi.png`), que já não existe. O shim troca pela normal na pasta do manifest
  (`core.registerSkin` intercetado); sem imagem hoje, fica o registo do shim.
- Imagens: em 2016 vinham do próprio agar.io. Agora vêm do jsDelivr/extensão e dos servidores da
  Miniclip (todos com CORS) e levam `crossOrigin="anonymous"`, senão o OpenFL não lê os píxeis.
  Os da Miniclip só mandam `Access-Control-Allow-Origin` a pedidos com `Origin` e não mandam
  `Vary: Origin`: uma cópia em cache de um pedido normal (site de hoje, core antes disto) não tem o
  cabeçalho e a imagem falha (na loja e no jogo). Por isso os pedidos CORS levam `?late2016=cors`.
