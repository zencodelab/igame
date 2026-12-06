#!/bin/sh
# Runs once, when the Postgres volume is first created: a separate database for the test suite.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c 'CREATE DATABASE fairline_test'
