# HueFound

HueFound finds the five main colors in a picture and tells you how much of the picture each one covers. It uses K-Means clustering from scikit-learn, served by a small Flask app.

**Live demo:** https://color-palette-ml.onrender.com
(It runs on a server that sleeps when nobody is using it, so the first visit can take about a minute.)

![HueFound showing an orange dahlia next to its five main colors](docs/screenshot.png)

## The idea

A photo can contain tens of thousands of slightly different colors. Counting the most common exact values doesn't help much, because one green leaf may hold hundreds of shades that each appear only a few times.

Clustering solves this by grouping similar shades together. Each pixel has a red, a green and a blue value, so it can be treated as a point in a three-dimensional space. Similar colors sit close to each other there, and K-Means finds the center of each crowd. Those centers become the palette.

<img src="docs/rgb-cube.png" width="420" alt="Pixels of the dahlia photo plotted in a red, green and blue cube, colored by group, with a ring around each of the five cluster centers">

*The dahlia photo as the model sees it. Each dot is a pixel, painted with the color of its group. The rings are the five cluster centers.*

K-Means is unsupervised. There is no training dataset and no saved model file: a new model is fitted to every picture, and it only learns from that picture.

## How it works

Everything happens in `extract_palette()` in [`app.py`](app.py).

1. **Clean up.** The photo is rotated according to its EXIF data, and transparent areas are placed on white.
2. **Shrink.** It is reduced to fit inside 400 × 400 pixels, which limits the work to 160,000 points.
3. **Sample.** If more than 12,000 pixels remain, 12,000 are picked at random for fitting.
4. **Fit.** K-Means looks for five centers. It starts from 10 different positions and keeps the result with the lowest inertia.
5. **Count.** Every pixel of the reduced picture, not only the sample, is assigned to its nearest center. The percentages come from these counts.
6. **Sort.** Colors are returned from the largest share to the smallest.

| Setting | Value | Reason |
| --- | --- | --- |
| `n_clusters` | 5 | Enough to describe most pictures while staying readable. Pictures with fewer than five colors get fewer clusters. |
| `n_init` | 10 | K-Means can settle on a poor solution, so it gets ten attempts. |
| `random_state` | 42 | The same file always gives the same palette. |
| Fitting sample | 12,000 pixels | Keeps the response fast on a small server. |

## How well it works

There are no "correct" palettes to score against, so these checks look at two practical questions. They were run on five small photos: a dahlia, a coffee cup, a pagoda, a cat and a rocket launch.

**Are five colors enough?** This table shows how much of the color variation in the photos is explained by different numbers of clusters, averaged over the five photos.

| Clusters | 2 | 3 | 4 | **5** | 6 | 8 |
| --- | --- | --- | --- | --- | --- | --- |
| Variation explained | 65% | 80% | 87% | **90%** | 92% | 94% |

The gain is small after five. For individual photos, five clusters explained between 82% (rocket) and 95% (pagoda).

**What do shrinking and sampling cost?** The palettes were compared with K-Means fitted to every pixel of the original photo.

- On four of the five photos, every color was within 4 levels out of 255 on each channel, and every percentage was within 2 points.
- The rocket photo was the exception. Its smallest clusters settled in a different place, with one channel off by 69 levels and one share off by about 3 points.
- The app took 0.10 to 0.14 seconds per photo, compared with 0.39 to 0.69 seconds for the full fit on the same machine.

In short, the large colors are dependable. The smallest one or two can change with small differences in the input.

## Limitations

- **Small accents can disappear.** K-Means favors large areas. In a test with a bright red square covering 0.5% of a grey gradient, no red appeared in the palette.
- **The colors are averages.** A center is the mean of its group, so the exact HEX value may not exist anywhere in the picture.
- **RGB distance is not human vision.** Two colors that are equally far apart in RGB can look very similar or very different to a person. Clustering in CIELAB would match perception more closely and is the most natural next step.
- **It doesn't know what is in the picture.** A large background counts more than a small subject.

## Run it locally

The project targets Python 3.12.

```bash
git clone https://github.com/youssefawala82/color-palette-ml.git
cd color-palette-ml
python -m pip install -r requirements.txt
python app.py
```

Then open http://127.0.0.1:5000.

## API

Send a picture as the multipart form field `image`:

```bash
curl -F "image=@photo.jpg" https://color-palette-ml.onrender.com/api/analyze
```

```json
{
  "colors": [
    { "hex": "#08271E", "rgb": [8, 39, 30], "percentage": 39.77 },
    { "hex": "#034849", "rgb": [3, 72, 73], "percentage": 35.44 }
  ],
  "count": 5
}
```

*(Shortened to two colors.)*

JPEG, PNG, WebP, GIF and BMP files up to 10 MB are accepted. If something is wrong with the file, the response has a 400 or 413 status and an `error` message.

## Project structure

```
app.py                       Flask server and the K-Means code
original_color_palette.py    The first version, a standalone script
templates/index.html         The page
static/                      Styles, JavaScript, font and sample pictures
docs/                        Images used in this README
```

The frontend is plain HTML, CSS and JavaScript with GSAP for animation, and it needs no build step. It shrinks large photos in the browser before uploading them. The palettes for the three sample pictures are stored in `static/js/app.js`, so regenerate them with `extract_palette()` if you change the model.

## Deploy to Render

Create a **Web Service** from the repository with these settings:

- **Build command:** `pip install -r requirements.txt`
- **Start command:** `gunicorn app:app --workers 1 --threads 2 --timeout 120`

## Credits

Sample photos: [dahlia](https://www.flickr.com/photos/vultilion/6056698931/) by vultilion and [pagoda](https://www.flickr.com/photos/danielbuechele/6061409035/) by danielbuechele, both [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/). Coffee cup by Rachel Michetti, CC0. The typeface is [Archivo](static/fonts/ARCHIVO-LICENSE.txt), and the animation library is [GSAP](https://gsap.com).
