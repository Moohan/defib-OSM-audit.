# Defib Register ↔ OSM Survey

A static, browser-based comparison and field-survey tool. It compares a locally selected defibrillator register workbook with OSM objects tagged as `emergency=defibrillator` (and, optionally, older AED tags).

## Data handling

- The workbook is read in the browser using SheetJS. It is not uploaded, sent to GitHub, or written to this repository.
- Register-to-OSM matching happens in the browser. Register coordinates and record details are not sent to Nominatim or Overpass.
- Nominatim receives only the selected local-authority name to locate its OSM administrative boundary.
- Overpass receives the OSM area ID and tag query for that boundary. It does not receive register records or coordinates.
- Survey statuses and notes are stored in this browser's local storage. They are not synchronised. Export the survey CSV to keep or transfer a copy.
- No workbook or register extract is included in this repository. Do not add one.

## Use limitations and emergency notice

For personal use and authorised in-person survey support only. Not for commercial purposes or as a public defibrillator-finding service. Do not publish or redistribute the source register or derived register-level maps. Check the data provider's terms before sharing records with others.

The Circuit Defib Finder: https://www.defibfinder.uk/

> Is this an emergency? This website is used to locate defibrillators, but it is not intended for use in an emergency. If you require urgent medical assistance, call 999 now.

If you witness a cardiac arrest, call 999.

## Workbook structure

The importer expects a worksheet with these columns:

- `unique_identifier`
- `location_name`
- `ladnm`
- `defibrillators_availability`
- `defibrillators_access_type`
- `lat`
- `long`

It recognises the `data_extract_2026-12-01` worksheet name but can use another worksheet when the expected column names are present. Only the selected local authority's records are retained in the active comparison.

## Matching and interpretation

- The default proximity threshold is 30 metres and can be set between 5 and 250 metres.
- Coordinates are compared using straight-line (Haversine) distance.
- Candidate pairs are considered from shortest to longest distance and each register record / OSM object is assigned at most once.
- Where either side has multiple candidates within the threshold, the match is flagged as ambiguous.
- A proximity match does not prove two records describe the same device. Names, access details, locations and current availability need checking.
- OSM ways and relations are represented by their centre coordinate. The standard OSM tag is `emergency=defibrillator`; older `emergency=aed` and `medical=aed` tags are optional and excluded by default.

## Run locally

Serve this directory over HTTP (the external libraries and map tiles require an internet connection):

```sh
python3 -m http.server 8000
```

Open http://localhost:8000 and select the workbook. No build step is required.

## Run on a private machine or network

This project is intended to run locally or on a private network, not as a public-facing website. Do not enable GitHub Pages or add an automatic Pages deployment workflow.

On the machine that will host the app, serve this directory over HTTP:

```sh
python3 -m http.server 8000 --bind 0.0.0.0
```

Open `http://localhost:8000` on the host, or `http://<host-address>:8000` from another device on the same trusted network. Restrict network access with the host firewall; do not expose the port to the internet. The workbook is selected in the browser that uses the app, and is not transferred to the host.

## External services

- Nominatim for one-off administrative-boundary lookup (OpenStreetMap).
- Overpass API for OSM defibrillator objects in the chosen area.
- OpenStreetMap tile service for the map display.
- SheetJS, Leaflet and Leaflet.markercluster are loaded from public CDNs.

Please use OSM services responsibly; large queries may be rate-limited or temporarily unavailable.
