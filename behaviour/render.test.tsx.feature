Feature: Browser render

  @UC-BROWSER-1
  Scenario: I choose a saved address
    When I choose a saved address
    Then the saved page opens

  @UC-BROWSER-2
  Scenario: I select an issue
    When I select an issue
    Then its tracker page opens

  @UC-BROWSER-3
  Scenario: I stop following issues
    When I stop following issues
    Then a selection leaves the page alone

  @UC-BROWSER-4
  Scenario: I return to a space
    When I return to a space
    Then the remembered address opens

  @UC-BROWSER-5
  Scenario: another module hands over an address
    When another module hands over an address
    Then it opens once

  @UC-BROWSER-6
  Scenario: Browser fails to start
    When Browser fails to start
    Then I can retry
