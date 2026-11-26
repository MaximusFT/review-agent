@echo off
rem Usage: panel.cmd {start|stop|restart|status|open|logs}
node "%~dp0..\..\bin\panel.js" %*
