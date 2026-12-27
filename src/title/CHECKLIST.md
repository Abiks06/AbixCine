# The new title page: nothing is lost

Everything the old title page (`src/pages/Title.tsx`) shows or does, and where it is in the new one
(`src/title/page/`). `src/title/page/checklist.test.tsx` has one test for every numbered line, under the
same number, and fails when a line has no test.

## What it is

| # | On the old page | In the new one |
|---|---|---|
| 1 | Backdrop filling the top of the page, and the room's light | The picture fills the window; the light follows it |
| 2 | Title lettering, or its name | First view |
| 3 | Year, age rating, length, minutes per episode, rating | First view, one line. What a short window has no room for is in Details |
| 4 | "Ends 23:14", for films | First view, and Details, under the length |
| 5 | Place in this week's chart | First view, and Details, the top line |
| 6 | Synopsis, with Read more | First three lines in the first view, all of it in Details |
| 7 | Kind, season label, original title, tagline, status, votes and where the rating is from | Details: kind at the top, votes under the rating, tagline above the synopsis, the rest under More facts |
| 8 | Genres that open their list | Details, the top line |
| 9 | "Releases 3 March" | First view |
| 10 | "In cinemas now", and when it streams | First view |
| 11 | Next episode, new episode, caught up | First view |
| 12 | Poster | Gone: the picture and lettering do its work. It still fills the window when a title has no backdrop |

## What can be done with it

| # | On the old page | In the new one |
|---|---|---|
| 13 | Play, Resume, Play new episode, Rewatch | First view, the large button |
| 14 | How far they are, and minutes left | First view: a line in the button, and the minutes |
| 15 | My List | First view |
| 16 | Sub or dub | First view, for anime |
| 17 | Back | The top bar's first button, on every page |
| 18 | Download, with quality, format and server | Details |
| 19 | Servers: their quality, and playing from one of them | Details, "Quality and servers". Looks for servers only once it is opened |
| 20 | Why there are no servers, and "Check anyway" | Details, "Quality and servers" |
| 21 | Trailer | Details. It also plays quietly behind the page after a moment |
| 22 | Loved it, Not for me | Details. Not before it is out |
| 23 | Collections | Details |

## Episodes

| # | On the old page | In the new one |
|---|---|---|
| 24 | Seasons, merged parts, Specials, seasons still to come | The season's name above the row opens the list |
| 25 | Picture, number, name, length, what it is about | On each card |
| 26 | Resume, Up next, Caught up, minutes left, progress, Watched | On each card |
| 27 | Mark an episode watched | On the card they are on or point at |
| 28 | Download an episode, its progress and options, play it from this PC | On the card they are on or point at; saved and running ones are always marked |
| 29 | Episodes that aren't out: when they air, and looking anyway | On each card |
| 30 | "Coming next" | The last card |
| 31 | Jump to an episode | Above the row. The row moves there while they type, Enter plays |
| 32 | Pages of fifty | A card at each end of the row; only the cards near the window are drawn |
| 33 | Watched episodes folded away | The row opens where they are, with the watched ones to its left |
| 34 | Mark the season watched, with Undo | Above the row |
| 35 | Download the season | Above the row |
| 36 | Season progress, speed, qualities, Review quality, Pause, Resume, Stop, Confirm, Keep | "Season downloads", opened above the row |
| 37 | Download quality and format | "Season downloads" |
| 38 | Smart Offline | "Season downloads" |
| 39 | A season without episodes, and the way to the first one | In the row's place |
| 40 | List or grid | Gone: there is one row, and jumping does what the grid was for |

## Around it

| # | On the old page | In the new one |
|---|---|---|
| 41 | The film series, how much of it is watched, which part this is | Its own row |
| 42 | More like this | Its own row |
| 43 | Cast, characters and voice actors, opening a person | Details, Cast. The first two are named in the first view, and a name opens Details at that person |
| 44 | "Behind the camera" | Details, after the cast |
| 45 | Director, writer, camera and score | Details, Behind the camera. The director or creator is also named in the first view |
| 46 | Budget against box office | Details, beside the length and rating, and under More facts |
| 47 | The technical sheet | Details, More facts |
| 48 | IMDb, official site, where the data is from and how old it is | Details, the end |

## When something is missing

| # | On the old page | In the new one |
|---|---|---|
| 49 | Loading | Empty cards and a quiet Play button |
| 50 | It couldn't be loaded: why, Try again, connecting the catalog, Home | In the middle of the picture |
| 51 | Only what the card knew could be shown: why, Try again | First view, instead of Play |
