Feature: Browser doors

  @UC-BROWSER-21
  Scenario: an agent saves project addresses
    When an agent saves project addresses
    Then the list includes valid addresses
