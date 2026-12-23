# Defib Register ↔ OSM Survey

A locally run, browser-based comparison and field-survey tool. It compares a workbook selected from your own device with existing OpenStreetMap defibrillator objects, then helps you review differences and record in-person survey findings.

This repository contains the software only. It does not contain The Circuit register, any register extracts, or survey exports. **It is not a hosted defibrillator finder or a public-facing map.**

## Data handling and privacy

- The workbook is selected in the browser and parsed locally with SheetJS. It is not uploaded to GitHub or sent to the local web server.
- Register names, addresses, identifiers, coordinates and attributes are not sent to Nominatim or Overpass.
- Nominatim receives only the selected local-authority name, to identify its OSM administrative boundary.
- Overpass receives an OSM area ID and a query for OSM defibrillator tags within that boundary. It does not receive register records or coordinates.
- Spatial Hub requests are made by the local server using a key supplied by the user in a local ignored file. The key is never embedded in the webpage, returned to the browser, written to logs or committed.
- The Spatial Hub request contains only the selected local-authority name and a fixed query for defibrillator features in the published Safety Features layer. The workbook and its rows are never sent to Spatial Hub.
- Map tiles are requested by the browser for the map area currently being viewed, as normal interactive map use.
- Survey statuses and notes are saved in that browser's local storage. They are not synchronised with GitHub or another device. Export the survey CSV to keep a copy.
- The local server caches only OSM boundary and Overpass responses in memory. The cache contains no Circuit workbook data and is cleared when the server stops. Spatial Hub results are not cached by the local server.
- The local server serves only the three app assets (`index.html`, `app.js` and `styles.css`) plus its two API routes. It does not provide directory listings or serve workbook, CSV, Python or other files from the project directory.
- No workbook, register extract or survey export belongs in this repository. The `.gitignore` excludes common Excel and CSV files as a safeguard, not as a substitute for checking changes before committing.

## Use limitations and The Circuit terms

The accompanying data extract has its own terms of reference. The terms supplied with the 1 December 2026 workbook state that the data must not be used commercially or in the creation of an app or map for the public. They also require a link to The Circuit Defib Finder and an emergency statement on any public-facing webpage.

This project is intended for an individual to run locally, using their own authorised copy of the workbook, to compare it with OSM and guide in-person verification. It is not intended to publish a register-derived map, provide a public search service, or distribute the workbook or derived register-level information.

The repository contains only generic software. Its MIT licence applies to the project code and documentation authored here; it does **not** grant a licence to The Circuit data, override the terms supplied with any workbook, or confer permission to publish or share register records or derived outputs. The source code being publicly readable does not itself authorise a public-facing use of the data. Anyone using a Circuit extract must obtain and follow the terms applicable to their own copy. Where it is unclear whether distributing or using this software is permitted by those terms, seek clarification from the data provider before use.

For the emergency information required by the workbook terms:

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
- A possible match is not a confirmed match, and an unmatched record is not necessarily absent from OSM. Field verification remains the purpose of the tool.

## Run locally

Requirements: Python 3.10 or later. The app uses Python's standard library for its local server and proxy; no Python packages need to be installed. Internet access is needed for the external map, OSM services and JavaScript libraries.

On the computer where you want to run the app:

```sh
git clone https://github.com/Moohan/defib-OSM-audit..git
cd defib-OSM-audit.
python3 server.py
```

Open http://localhost:8000 and select your own authorised workbook. Stop the server with `Ctrl+C`.

The server binds to `127.0.0.1` by default, so the app is available only on that computer. It serves only the app assets and API routes; it does not expose the directory contents.

### Configure Spatial Hub Scotland

1. Register for a free personal account at [Spatial Hub Scotland](https://data.spatialhub.scot/user/register), then sign in. Spatial Hub says a unique AuthKey is generated automatically for your account; the help centre explains its purpose and what to do if you lose it.
2. From the app directory, create the local key file. This command prompts without echoing the key:

   ```sh
   read -rsp "Spatial Hub AuthKey: " key
   printf '%s' "$key" > spatialhub_authkey.txt
   unset key
   chmod 600 spatialhub_authkey.txt
   ```

3. Restart `server.py` if it is already running, then reload the app. The source status should report that a local key is configured.

The key file is excluded by `.gitignore`, and the server's static-file allowlist prevents it from being downloaded. Keep the app on localhost or a trusted private network; do not port-forward it. If the WFS request returns 403, check the key and account access, then contact `spatialhub@improvementservice.org.uk` if needed.

## Run on a trusted private network

To let another device on the same trusted home network access the app, run:

```sh
python3 server.py --host 0.0.0.0 --port 8000
```

Then open `http://<host-address>:8000` from the other device. Restrict port 8000 to the trusted LAN using the host firewall, do not configure router port forwarding, and do not expose this server to the internet. The workbook is selected in the browser on the client device and is not transferred to the host.

Each person should run their own private instance and use their own authorised workbook copy. Do not turn this into a shared hosted service for other users' workbooks.

## OpenStreetMap services and responsible use

The app uses these services:

- **Spatial Hub Scotland Safety Features** supplies an optional, independent defibrillator layer. It is not automatically matched against the workbook or OSM. The app queries the published `sh_styf:pub_styf` WFS feature type, filtering to the selected local authority and `category='Defibrillator'`. Documented fields include `local_authority`, `feature_id`, `category`, `uprn`, `address`, `notes` and `sh_date_uploaded`; coordinates are supplied as GeoJSON geometry. The national dataset is an annual compilation of local-authority submissions, so coverage varies and an empty result does not mean that an authority has no defibrillators. The live dataset page lists 26 October 2026 as its latest update. Spatial Hub labels the dataset Open and its machine-readable metadata points to Open Government Licence v3, while a data.gov.uk catalogue record has displayed no licence; check the current source metadata and attribution before redistributing data.
- A free Spatial Hub Scotland account is required to access the service. Spatial Hub says a unique AuthKey is generated automatically when you create your account. Put that personal key in a text file named `spatialhub_authkey.txt` beside `server.py`. The file is ignored by Git and is not served by the local web server. Restrict its permissions (`chmod 600 spatialhub_authkey.txt`). Do not use a key copied from Spatial Hub's public preview map or share your personal key. Spatial Hub warns that putting a user's key into a public-facing map or app can expose it; this app keeps the key on the local server and should remain private.
- **Nominatim** for one-off local-authority boundary lookup. The local server identifies itself with a stable application User-Agent and contact link, caches lookups in memory for 30 days, and spaces uncached requests by at least 1.1 seconds. The request is triggered by the user's action; this is not a general-purpose geocoder.
- **Overpass by Private.coffee** for a single local-authority query of existing OSM defibrillator objects. The local server identifies the app, caches identical queries in memory for 6 hours, and spaces uncached queries by at least 10 seconds. The service describes itself as free for project use and asks users to share resources fairly.
- **Standard OpenStreetMap raster tiles** for the interactive map. The app uses the required single-hostname HTTPS tile URL and visible attribution. The browser requests tiles for the map currently being viewed; the app does not prefetch, bulk-download or offer offline tile storage.

Spatial Hub attribution shown in the app: "Contains OS data © Crown copyright and database right 2026 and Scottish local authority data from the Spatial Hub". Spatial Hub's published metadata and terms apply independently of this project's MIT software licence.
- **SheetJS, Leaflet and Leaflet.markercluster** are loaded from public CDNs. Their own licences and terms apply separately.

Public OSM services are shared community resources and are best-effort, not guaranteed services. Do not repeatedly retry failed requests, automate repeated area queries, prefetch map tiles, or use this app as a high-volume service. The OSM endpoints and their policies can change; review the current policies before distributing updates:

- Tile Usage Policy: https://operations.osmfoundation.org/policies/tiles/
- Nominatim Usage Policy: https://operations.osmfoundation.org/policies/nominatim/
- Overpass API guidance: https://wiki.openstreetmap.org/wiki/Overpass_API
- Private.coffee Overpass service: https://overpass.private.coffee/

A local proxy is used because browser JavaScript cannot set the HTTP User-Agent header. It sends only the selected authority lookup and the selected-area OSM query upstream, never the workbook records.

## Licensing

The project source code and documentation authored in this repository are available under the MIT Licence. See [LICENSE](LICENSE).

This software licence does not apply to The Circuit data, OSM data, Spatial Hub data, or third-party libraries and services. OSM data is made available under the Open Database Licence (ODbL); see https://www.openstreetmap.org/copyright. Spatial Hub's dataset metadata currently identifies Open Government Licence v3; see the source dataset page for current terms and attribution.
