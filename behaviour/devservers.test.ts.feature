Feature: Browser devservers

  @UC-BROWSER-10
  Scenario: I check local development servers
    When I check local development servers
    Then only responsive servers appear
