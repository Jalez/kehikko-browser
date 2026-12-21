Feature: Browser on the desktop
  @UC-BROWSER-29
  Scenario: The page belongs to its viewer
    Then the agent reads the same page through the native surface and Chrome

  @UC-BROWSER-30
  Scenario: Switching views and returning to a streamed page
    Then a native page opens blank, hides, returns and closes
    And a host without a native page keeps the stream
