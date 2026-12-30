@echo off
setlocal enabledelayedexpansion

REM ==============================================================
REM  Crawl https://example.com/path/XX for every two-letter combo
REM  (aa, ab, ... zz = 676 requests) and append the response to a
REM  text file as:  XX: <response>
REM ==============================================================

REM ---- settings ------------------------------------------------
set "BASEURL=http://localhost:8080/icaosearch/seearch/ad/"
set "OUTFILE=airports_output.txt"
set "MAXTIME=2100"          REM max seconds PER request (2100 = 35 min). Remove --max-time below to disable entirely.
set "CONNTIMEOUT=60"        REM seconds to wait for the initial connection before giving up
REM --------------------------------------------------------------

REM Start with a clean file. Comment out this line to keep appending across runs.
if exist "%OUTFILE%" del "%OUTFILE%"

set /a total=26*26
set /a count=0

for %%a in (a b c d e f g h i j k l m n o p q r s t u v w x y z) do (
    for %%b in (a b c d e f g h i j k l m n o p q r s t u v w x y z) do (
        set /a count+=1
        set "combo=%%a%%b"

        echo [!count!/!total!] fetching !combo! ...

        REM Write "XX: " with NO trailing newline.
        <nul set /p "=!combo!: " >> "%OUTFILE%"

        REM Fetch the URL and append the raw response body.
        curl -sS --connect-timeout %CONNTIMEOUT% --max-time %MAXTIME% "%BASEURL%/!combo!" >> "%OUTFILE%"

        REM Capture curl's exit code immediately (echo below would reset it).
        set "rc=!errorlevel!"

        REM Terminate the line.
        echo.>> "%OUTFILE%"

        if "!rc!"=="0" (
            echo       ok
        ) else (
            echo       ERROR ^(curl exit code !rc!^)
        )
    )
)

echo.
echo Finished. %total% combinations processed. Output written to "%OUTFILE%".
endlocal