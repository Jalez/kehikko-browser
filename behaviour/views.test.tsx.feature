Feature: Browser views

  @UC-BROWSER-13
  Scenario: I filter the console
    When I filter the console
    Then the chosen levels are visible

  @UC-BROWSER-14
  Scenario: I use Clear and Open DevTools
    When I use Clear and Open DevTools
    Then the console sends the requested actions
