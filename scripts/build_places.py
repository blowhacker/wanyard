"""Rebuild the offline place picker from GeoNames cities5000, admin1 and country data.

Usage: python3 scripts/build_places.py DIRECTORY_WITH_DOWNLOADS
Source: https://download.geonames.org/export/dump/ (CC BY 4.0).
"""
import gzip
import json
from pathlib import Path
import sys
import zipfile


def build(source):
    def lookup(name, column):
        lines = (source / name).read_text(encoding="utf-8").splitlines()
        return {r[0]: r[column] for line in lines if line and not line.startswith("#")
                for r in [line.split("\t")]}

    countries = lookup("countryInfo.txt", 4)
    regions = lookup("admin1CodesASCII.txt", 1)
    places = []
    with zipfile.ZipFile(source / "cities5000.zip") as archive:
        for line in archive.open("cities5000.txt"):
            row = line.decode("utf-8").split("\t")
            name, ascii_name, country = row[1], row[2], row[8]
            region = regions.get(country + "." + row[10])
            area = ", ".join(dict.fromkeys(x for x in (region, countries.get(country, country)) if x))
            places.append((int(row[14]), [name, area, round(float(row[4]), 4),
                                          round(float(row[5]), 4), ascii_name if ascii_name != name else ""]))
    places.sort(key=lambda item: item[0], reverse=True)
    payload = json.dumps([p for _, p in places], ensure_ascii=False, separators=(",", ":"))
    path = Path(__file__).resolve().parents[1] / "src/wanyard/static/places.json.gz"
    path.write_bytes(gzip.compress(payload.encode(), mtime=0))
    print(len(places), "places")


if __name__ == "__main__":
    build(Path(sys.argv[1]))
