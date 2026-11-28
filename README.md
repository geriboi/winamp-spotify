# Winamp-stílusú Spotify lejátszó

Klasszikus Winamp 2.x kinézetű webes lejátszó (főablak, equalizer, lejátszólista), ami mögött a Spotify szól.
Nincs szerver: a böngészőben fut, a Spotify Web API-t és a Web Playback SDK-t használja (PKCE bejelentkezés).

## Indítás

Kell hozzá Python 3 (vagy bármilyen statikus webszerver):

```
cd winamp-spotify
python3 -m http.server 8888 --bind 127.0.0.1
```

Majd böngészőben: **http://127.0.0.1:8888/** (fontos: `127.0.0.1`, nem `localhost`, mert a Spotify a `localhost`-ot nem fogadja el redirect URI-nak).

Spotify nélkül is elindul demó módban (néma, szimulált lejátszás), így a kinézet azonnal kipróbálható.

## Spotify beállítása (egyszer)

1. https://developer.spotify.com/dashboard → **Create app**
2. Redirect URI: `http://127.0.0.1:8888/`
3. APIs used: **Web API** és **Web Playback SDK**
4. Mentés után másold ki a **Client ID**-t.
5. Az alkalmazásban kattints a jobb alsó villám logóra → *Spotify Client ID beállítása…* → illeszd be → *Mentés és bejelentkezés*.

A lejátszáshoz **Spotify Premium** kell. Fejlesztői módban az app tulajdonosán kívül csak azok tudnak belépni, akiket a dashboardon a *User Management* alatt felveszel.

## Lejátszólisták hozzáadása

- **ADD → Dal keresése a Spotify-on…** (vagy `F` billentyű): előadóra / címre keres, kattintásra hozzáadja a dalt, Shift+kattintásra hozzá is adja és el is indítja. Link beillesztése is működik itt.
- **ADD** gomb (vagy a főablak eject gombja) → *Spotify link / URI hozzáadása…*: lejátszólista, album vagy dal linkje (Spotify-ban: Megosztás → Link másolása).
- **ADD → Saját lejátszólistáim…**: a fiókod listái, kattintásra hozzáadja őket.
- **ADD → Kedvelt dalok**.
- A lista automatikusan mentődik a böngészőben, és **LIST OPTS**-ban fájlba menthető / onnan betölthető.

Megjegyzés: a Spotify 2026-os fejlesztői szabályai szerint egyes, nem általad létrehozott lejátszólisták tartalmát az API nem adja ki. Ilyenkor hibaüzenetet kapsz; a saját és közös listáid, albumok és dalok működnek.

## Kezelés

| Billentyű | Funkció |
|---|---|
| Z / X / C / V / B | előző / lejátszás / szünet / stop / következő |
| S / R | keverés / ismétlés |
| ← / → | tekerés 5 mp |
| ↑ / ↓ | hangerő |
| F | dal keresése a Spotify-on |
| L | link hozzáadása |
| Del, Enter, Ctrl+A | kijelöltek törlése, lejátszása, mind kijelölése |
| Ctrl+D | méret (1x / 2x / 3x) |

- Lejátszólista: dupla katt = lejátszás, húzással átrendezhető, REM / SEL / MISC menük (törlés, kijelölés, rendezés).
- Időkijelzőre kattintva eltelt / hátralévő idő; a spektrumra kattintva spektrum / oszcilloszkóp / ki.
- Jobb klikk a főablakon vagy a villám logó: menü.

## Korlátok

- A spektrum-analizátor és az EQ **csak kinézet**: a Spotify nem ad hozzáférést a hangjelhez, így se valódi spektrumot, se hangszínszabályzást nem lehet csinálni. A balansz szintén csak vizuális.
- A kbps/kHz kijelzés jelképes (320 / 44).

## Fájlok

- `index.html` – az ablakok szerkezete
- `style.css` – a teljes Winamp-szerű kinézet CSS-ben (nincsenek eredeti skin képek)
- `spotify.js` – bejelentkezés, API hívások, Web Playback SDK
- `app.js` – lejátszó logika, kijelzők, lejátszólista, menük
