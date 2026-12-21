Feature: Browser warm

  @UC-BROWSER-11
  Scenario: I return to a kept page
    When I return to a kept page
    Then it appears without navigating

  @UC-BROWSER-12
  Scenario: a newer page is available while I type
    When a newer page is available while I type
    Then I can choose whether to reload
