@echo off
rem setup_pico.bat - copies the firmware in the pico folder onto the Raspberry Pi Pico.
rem The Pico must already run MicroPython (README, step 3). Close Thonny first.
call "%~dp0start.bat" --setup-pico %*
